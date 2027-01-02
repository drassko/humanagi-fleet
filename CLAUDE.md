# CLAUDE.md — HumanAGI Fleet platform

This file tells Claude Code how to build the HumanAGI Fleet platform: what it is, the rules that must never be broken, the architecture, the contracts, the feature specs and the UI design system. It is derived from the **HumanAGI Fleet — Architecture Design Document (v2.0, rev. 1, Dec 2026)**, the decisions in its decision log, the Key Screens canvas and the HumanAGI Fleet design system.

- **Source of truth, in order:**
  1. `docs/architecture/architecture-design.md` (the Architecture Design Document) and the ADRs in `docs/adr/`. When this file and the design document disagree, the design document wins. Raise the conflict; do not silently pick one.
  2. This file, for everything the design document does not cover (working rules, conventions, workflow, repository layout, and content marked here as not yet in the design document).
  3. For UI, which the design document does not cover: `docs/design-system/tokens.css` → `docs/design-system/components/*.md` → `docs/design-system/README.md` → `docs/screens/source/*.html` → `docs/screens/*.png`. Screens illustrate; their sample robots and values are not specifications.
- This file deliberately repeats much of the design document so it is in context in every session. The two must stay identical where they overlap: change both in the same PR, and run the drift check (§5.1 step 7).
- When something is not specified here or in the design document, choose the simplest option that respects the rules below, state the assumption in the PR, and propose an ADR if the choice is architectural.
- "HumanAGI Fleet" is a working product name. There is no logo yet.

**Reference material in this repository** (read the relevant file before working on a feature; these are not auto-loaded)
- `docs/architecture/architecture-design.md` — the Architecture Design Document (source of truth); `docs/architecture/humanagi-fleet-architecture.drawio` + `.png` — architecture diagram.
- `docs/adr/` — Architecture Decision Records ADR-0001 … ADR-0063 (one per decision D-01 … D-39; ADR-0041 replaces ADR-0029 for D-29; ADR-0050 replaces ADR-0010 for D-10; ADR-0025 and ADR-0030 were written in F-00, ADR-0037 in F-03, ADR-0038 in F-01, ADR-0035 in F-05, ADR-0031, ADR-0032, ADR-0034, ADR-0036 and ADR-0039 in F-04, ADR-0033 in F-31; ADR-0040, which refines D-31, D-33, D-34 and D-37 and has no decision of its own, in F-39; ADR-0041 in F-06; ADR-0042 and ADR-0043, which refine D-27 and D-25 and have no decision of their own, in F-07; ADR-0041 was amended, and ADR-0025 noted, in F-41; ADR-0044 and ADR-0045, which refine D-37, D-25, D-22 and D-27 and have no decision of their own, in F-08, which also amended ADR-0011, ADR-0035, ADR-0037 and ADR-0042; F-11 amended ADR-0015 and ADR-0031 and noted ADR-0037 and ADR-0017; ADR-0046, which amends D-10 and has no decision of its own, in F-12, which also amended ADR-0005 and ADR-0015 and noted ADR-0030, ADR-0037, ADR-0041, ADR-0042, ADR-0043, ADR-0044 and ADR-0045; ADR-0047, ADR-0048 and ADR-0049, which refine D-23 and D-12 and have no decision of their own, in F-13, which also amended ADR-0023 and the F-12 design; ADR-0050 and ADR-0051, the second of which refines D-37 and D-25 and has no decision of its own, in F-20a, which also amended ADR-0024, ADR-0037, ADR-0044 and ADR-0046; ADR-0052, an exception to D-18 and NFR-06 with no decision of its own, in F-45, which also noted ADR-0037 and ADR-0044; F-46 noted ADR-0052, ADR-0037 and ADR-0044; ADR-0053, ADR-0054, ADR-0055 and ADR-0056, which refine D-23 and have no decision of their own, in F-15a, which also amended ADR-0023, ADR-0047 and ADR-0049; ADR-0057, which refines D-23 and D-15 and has no decision of its own, in F-15b, which also noted ADR-0053, ADR-0055 and ADR-0056; ADR-0058, which refines D-24 and has no decision of its own, in F-16, which also noted ADR-0024, ADR-0050 and ADR-0051; ADR-0059, which refines D-24 and has no decision of its own, in F-17a, which also noted ADR-0024 and ADR-0058; ADR-0060, which refines D-24 and has no decision of its own, in F-17b, which also noted ADR-0024, ADR-0058 and ADR-0059; ADR-0061, which refines D-15 and D-23 and records the POI task decisions, in F-15d, which also noted ADR-0015 and ADR-0057; ADR-0062, which refines D-24, D-27 and D-29 and records the mission delivery decisions, in F-18a, which also noted ADR-0024, ADR-0027, ADR-0041, ADR-0053, ADR-0057, ADR-0059 and ADR-0061; ADR-0063, which refines D-06 and D-24 and records the POI progress decisions, in F-18b, which also noted ADR-0062) and the template.
- `docs/backlog.md` — phase 1 build order with acceptance criteria and the EGM mode per item.
- `docs/design-system/` — tokens (`tokens.css` is the source of truth; `tokens.json` is generated from it), component styles and component guidelines.
- `docs/screens/` — PNG screenshots of the 7 key screens in dark and light themes; `docs/screens/source/` — their HTML markup for exact spacing and structure.
- `docs/inputs/` — material from the team that Claude Code must use instead of inventing (existing edge code and protobuf files, sample maps and sensor data). See its README for what is still missing.
- `docs/designs/` — per-feature designs approved through EGM (created as work proceeds).

The originals live in claude.ai (Architecture Design Document: https://claude.ai/artifact/VfcWgnX9kkhgDhkLSFAd8W · Key Screens: https://claude.ai/artifact/XpRjEqvWWc6TbaPraDRCiP · Design system: https://claude.ai/artifact/1zZFP1eQ23ud5cbGioH8YS). Those links are private to the owner; the copies in `docs/` are what Claude Code uses. When the originals change, re-export them into `docs/`. A fix made only in a `docs/` copy is lost at the next re-export, so make every fix in the original too.

---

## 1. What we are building

A multi-tenant platform that monitors, dispatches and reports on two robot roles:

- **Inspection**: Unitree quadrupeds (A2 in the design system) walk routes of points of interest (POIs) and capture sensor data (thermal, ultrasonic, acoustic camera, visual). Data is analysed on the robot, on platform workers or by external workers; thresholds raise alarms; missions produce reports.
- **Meet & Greet**: Unitree humanoids (G1) guide guests to rooms and people; routes can be changed live by operators.

It runs in three modes from the **same signed container images**: our shared cloud (many tenants), a dedicated cloud stack per customer, and self-hosted on a customer's Linux server (including air-gapped).

**Phase 1 is a complete product for both roles.** Phase 2 adds MQTT, a warm standby, LoRaWAN, monitoring, calendar integration, CMMS webhooks and multi-robot route splitting. Phase 3 adds the optional Helm chart (can move to phase 2 on demand), engineering dashboards, fleet traffic coordination and Iceberg exports. **Build phase 1 features only unless a task says otherwise.**

Control is **missions-only**: dispatch, pause, resume, skip POI, return to dock, stop request, live route edits. There is no joystick or teleoperation, and none may be added without an ADR.

---

## 2. Non-negotiable rules

Break none of these. If a task seems to require it, stop and ask.

**Robots and safety**
1. The **robot always opens the connection** (gRPC to `robot-link` and `ingest`). Nothing on the platform ever connects to a robot. No inbound ports on robots.
2. The robot's **ROS 2 network is isolated**; the edge agent is the only bridge. Never expose ROS 2/DDS, rosbridge or SDK ports to any network.
3. The platform **Stop is a software stop request, not an E-stop.** Every Stop control shows the hint: "Sends a stop request. Not an emergency stop — use the robot's E-stop for safety." Stop is never bound to a single unmodified key; it needs press-and-hold (600 ms) or a confirm step.
4. Every **command** carries an ID, an expiry time and the mission/route revision it applies to. Expired commands are never applied; repeated IDs are ignored; robots answer accepted / rejected-with-reason / completed.
5. **Virtual zones are not safety barriers.** Keep-out and speed masks are enforced by the robot's own navigation; platform validation is a planning aid. Never word the UI as if a zone makes an area safe.
6. A robot **never enters a keep-out area, never exceeds a speed zone, never drops a POI without recording a skip and its reason, and never changes the published map.** Robot-side route changes are local revisions of the current run only.
7. Resetting a robot after a critical error requires an operator to confirm the area is safe, and is audited.

**Data and tenancy**
8. Every tenant-owned table has `tenant_id` and **PostgreSQL row-level security**. Set the tenant context on every request and every background job. Role checks in the API are a second layer, not a replacement.
9. **No silent data loss.** The upload integrity chain (SHA-256 per chunk, per file, run manifest checksum, read-back verification) is mandatory; robots delete local data only after a "verified" acknowledgement.
10. Object storage is accessed **only through the S3 API.** No RustFS-specific calls, no preview features (MinIO on-disk compatibility, S3 Tables). Browsers and robots only ever get short-lived signed links.
11. Analysis work and its source data are written **in the same transaction**: a job, or a ready-for-analysis row that becomes exactly one job per analyser (ADR-0046). Workers are idempotent.
12. Nothing changes a **published map** without a person. Robot-reported obstacles become proposals (temporary closure or map change) that a site manager accepts or dismisses.

**Security**
13. TLS 1.3 everywhere; mutual TLS for robots, with the tenant and robot ID taken from the client certificate.
14. **Outbound access only by allow-list** (ADR-0028): only `exporter` (customer storage, webhooks, cloud sign-in, SMTP relay) and `keycloak` (tenant identity providers, SMTP relay) can reach outside, each only to its configured hosts; workers only through an optional model-download proxy; every other container has no route out. Application emails are sent by `exporter`. Data ports (PostgreSQL, object storage) are never published outside the Docker network.
15. Secrets never appear in logs, URLs, error messages or the console after creation. API keys are stored as Argon2id hashes; stored customer secrets use envelope encryption.
16. Every command, configuration change, credential change made through the platform, and support access goes to the **append-only, hash-chained audit log**. Credential changes made inside Keycloak (logins, password and authenticator changes) are recorded by Keycloak's event store, kept at least 12 months.
17. Integration credentials can never exceed the permissions of the admin who created them. Revocation is effective everywhere within 60 s.

**Contracts**
18. No breaking change to a contract without a new major version: protobuf packages use semver (`humanagi.robot.v1`), REST is under `/v1`, the Data API under `/data/v1`, export files under `…/humanagi/v1/`. Within a version, changes are additive only.
19. Reliability lives at the **application level** (sequence numbers, state snapshot after reconnect, command expiry), never in assumptions about the transport. This is what lets gRPC be swapped for MQTT in phase 2.
20. **Uploads never move to MQTT**; they stay on `Ingest.Upload`.

**UI**
21. Use **design tokens only** (CSS custom properties). No raw hex values in product code.
22. **Status and severity colours are reserved**: never reuse them for anything else, and always pair them with their icon and word. Colour is never the only signal.
23. **Themes are never mixed**: a screen is entirely dark or entirely light. Dark is the default; light is a full equal theme, not a reports-only mode.

---

## 3. Architecture at a glance

Phase 1 runs as about eleven containers on one Docker Compose host. People and outside systems reach the platform only through Nginx and the Fastify API. Robots reach it only through `robot-link` (commands, status) and `ingest` (uploads). Everything else talks through PostgreSQL (data, jobs, live events) and object storage (files). Data leaves for customer clouds only through the `exporter` and the Data API.

| Container | Built with | Responsibility |
| --- | --- | --- |
| `nginx` | Nginx | TLS for browsers; serves the console's static files; proxies REST and WebSocket to `api` |
| `api` | Fastify, TypeScript | REST API, WebSocket live updates, login checks, roles and tenant scope, audit log, Worker API, Data API (`/data/v1`), short-lived file links. Domain modules: fleet, missions, maps, routes, sensors, alarms, reports, Meet & Greet, tenants, integrations |
| `robot-link` | Node.js gRPC server, TypeScript | One stream per connected robot on port 8443 of the robot hostname (ADR-0042, F-08 amendment); commands with expiry and acknowledgement; status, position and events in; publishes live events. **The only component that talks to robots** |
| `ingest` | Node.js gRPC server, TypeScript | Chunked uploads, checksum verification, files to object storage, metadata to PostgreSQL, ready-for-analysis records |
| `worker` | Python | CPU analysis (vibration spectrum, thermal hotspots, acoustic leaks), reports, map processing (import checks, display grids), **route planning** (own high-priority queue) |
| `worker-gpu` (optional, `gpu` profile) | Python, CUDA | Heavy vision models such as PPE detection |
| `exporter` | Python | Push exports to customer cloud storage; outbound webhooks; application emails; outbound access to configured targets only (ADR-0028) |
| `postgres` | PostgreSQL 17, TimescaleDB (Community), PostGIS | All structured data, time series, map geometry, job queue tables (ADR-0050), LISTEN/NOTIFY live events |
| `objectstore` | RustFS 1.0, single node, pinned 1.0.x | Raw captures, processed outputs, map point clouds, graph files and grid images, reports, backups. Customers may use their own S3 |
| `keycloak` | Keycloak | OIDC login, SSO (Entra ID, LDAP), MFA (required for admins), OAuth client credentials for integrations; outbound access to configured identity providers and SMTP relay only (ADR-0028) |
| `provision-broker` | Node.js, TypeScript (api image) | Holds the Keycloak provisioning secret and the provisioning database login (`humanagi_provisioner`, limited to the provisioning functions); serves invitation and tenant verbs to `api` only, over mutual TLS 1.3; no published port; on its own network with `api`, `keycloak` and `postgres` (F-31, F-39, ADR-0034, ADR-0040) |
| `backup` | pgBackRest | Nightly base backups, continuous WAL archiving, object-store copies |

Phase 2 adds `mqtt` (Mosquitto, EMQX or NATS — to choose), a standby host, and `prometheus` + `grafana` + `loki` (`monitoring` profile).

**Network zones**: 1 robot internal (ROS 2, firmware; reachable from nothing) → 2 robot edge agent (dials out only) → 3 platform services → 4 data (reachable from zone 3 only) ← 5 users, workers, customer systems (through Nginx 443 only).

---

## 4. Repository layout (proposed)

A monorepo. Create this structure when scaffolding; change it only through an ADR.

```text
apps/
  console/              React + TypeScript SPA (Vite), TanStack Router/Query, deck.gl, three.js (phase 2)
services/
  api/                  Fastify (TypeScript): REST /v1, WebSocket, Worker API, Data API /data/v1
  robot-link/           Node.js gRPC server: RobotLink.Connect
  ingest/               Node.js gRPC server: Ingest.Upload
workers/
  worker/               Python: analysis, reports (headless Chromium), map processing, route planning
  worker-gpu/           Python + CUDA: heavy vision models
  exporter/             Python: push exports (pyarrow + AWS/Azure/GCS SDKs), webhooks
edge/
  agent/                Robot-side edge agent (Jetson, Ubuntu, ROS 2, Unitree SDK2) — evolves the existing gRPC Edge Comms Agent
  drivers/              Sensor driver containers (one per sensor model)
  shim/                 Robot-side shim for today's Edge Comms Agent (F-41); its translation layer is retired robot by robot after the robot software rework, and its v1 modules move into the agent (F-33)
packages/
  proto/                humanagi.robot.v1 protobuf (Envelope, RobotLink, Ingest), generated TS + Python
  design-system/        tokens (generated from docs), Tailwind theme on hf- names, shadcn/ui components on Base UI, Storybook
  robot-identity/       Robot identity: enrollment tokens, certificate profile and signer core, identity parser, robot-link TLS credentials (server-only; ADR-0043)
  db/                   Shared database entry point: tenant transactions, audit writer, LISTEN/NOTIFY live bus, job enqueue (server-only; ADR-0044); python/ is its Python twin, humanagi_db (ADR-0051)
  robot-sim/            Simulated robots and a test link server (dev and CI only)
  shared/               Shared TypeScript types and JSON Schemas (manifest, descriptors, events)
  sensor-schema/        JSON Schema for sensor and sensor-platform descriptors
db/
  migrations/           SQL migrations (run as a one-shot container on upgrade)
deploy/
  compose/              docker-compose.yml, profiles (gpu, monitoring), .env.example, dev override
  humanagi-cli/         install | upgrade | backup | restore | status | logs (| promote in phase 2)
  helm/                 Phase 2–3 only
docs/
  architecture/         Architecture Design Document (exported) and diagram
  adr/                  Architecture Decision Records (NNNN-title.md)
  designs/              Per-feature designs approved through EGM (<item-id>-<slug>.md)
  design-system/        Tokens, component styles and guidelines
  screens/              Key screen screenshots (dark + light) and their HTML source
  inputs/               Team-provided inputs: existing edge code, protos, sample maps and sensor data
  backlog.md            Phase 1 build order and acceptance criteria
tools/                  Repository checks run in CI (doc drift, forward-only migrations, workspace tests) — ADR-0025
```

**Tooling** (ADR-0025): Node.js 24 LTS with pnpm 10 workspaces and a pnpm catalog for shared versions; TypeScript 6.0 strict mode everywhere (7.0 waits for typescript-eslint support); dbmate for forward-only SQL migrations; Python 3.12 with `uv` (exception, ADR-0041: `packages/proto/python` and `edge/shim` target Python 3.8 and 3.10, the robots' runtime); `buf` for protobuf lint, generation and breaking-change checks; Vitest for TypeScript tests; pytest for Python; Playwright Test for the console's end-to-end tests, while story tests run in Vitest browser mode with Playwright as its provider; ESLint + Stylelint + Prettier; Ruff + mypy.

**Commands** (targets to implement when scaffolding; keep these names):

```bash
pnpm install                     # all TypeScript workspaces
pnpm dev                         # dev secrets + certs and the dev robot CA (needs OpenSSL 3), pull and build images, migrate, provision database logins, docker compose up with the dev override, wait until healthy
pnpm test                        # all TypeScript unit tests
pnpm test:db                     # database tenancy tests, run inside the Docker network (api-test container)
pnpm test:e2e                    # Storybook stories and component tests in both themes with axe (Vitest browser mode, Playwright); console end-to-end tests (Playwright Test)
pnpm lint && pnpm typecheck
buf lint && buf breaking --against '../../.git#branch=develop,subdir=packages/proto'   # in packages/proto
uv run pytest                    # inside each Python worker
pnpm db:migrate                  # apply db/migrations against the dev database
```

---

## 5. Working conventions for Claude Code

### 5.1 Feature workflow with EGM (Elephant-Goldfish Model plugin)

Install once per machine: `claude plugin marketplace add google/elephant-goldfish-model`, then `claude plugin install egm@egm`, then start a new session.

1. Pick the next item from `docs/backlog.md` (in order, unless told otherwise). Set its status to `designing`.
2. **Full mode** (items marked Full): `/egm:egm-brainstorm` → `/egm:egm-draft` → `/egm:egm-review` → `/egm:egm-resolve`. Base the design on the architecture document sections and the decisions (D-xx, one ADR each in `docs/adr/`) the item names; cite them in the design. If an item names no decision for a choice it must make, the design proposes a new ADR. Ask the human the open questions; do not decide architecture alone.
3. **Lite mode** (items marked Lite, refactors, fixes): `/egm:egm-lite` (EGM plugin 0.2.0 or later) — critique pause → `checklist` (writes `egm_lite_checklist.md`) → `goldfish` spec review (required for backlog items) → human approval → `exec` → `goldfish` diff review.
4. Do not write production code until the human approves the design. Save the approved design as `docs/designs/<item-id>-<slug>.md` (for example `docs/designs/F-08-robot-link.md`) and set the item to `approved`. For a Lite item the approved design is the approved `egm_lite_checklist.md`, copied to `docs/designs/<item-id>-<slug>.md`; copy it again after the diff review if the checklist changed, so the saved file matches what was built.
5. Implement against the design and the item's acceptance criteria; set `building`, then `done` when the definition of done in `docs/backlog.md` is met.
6. A design may refine the architecture but not contradict it. If it must change a decision, write a new ADR (superseding the old one) in the same PR and flag it to the human.
7. After each milestone, run `/egm:egm-drift-report` on `docs/designs/` and fix code or documents that have drifted. Also check this file against `docs/architecture/architecture-design.md` and `docs/design-system/` (CI runs the automated part of this check from F-00 on; prose still needs a read).

### 5.2 Inputs, not inventions

- The robot protocol (ADR-0041) keeps the fixed `Envelope`, its field numbers and the services. Existing Edge Comms Agent messages in `docs/inputs/` are carried over where they are clean, and replaced, with a recorded reason, where they fail the check against the inputs. Missing fields get new numbers; numbers are never reused. Today's agent reaches the platform through a robot-side shim (F-41). Body fields 30–39 are reserved for the config path (30 and 31 carry deliveries, F-18a).
- Use the real sample maps and sensor data in `docs/inputs/` for map processing, the map editor, the route planner, drivers and analyzers. If an input is missing, stop and ask for it; do not fabricate sample data that tests would then depend on.
- **Fixture policy.** Synthetic test data is allowed, and expected, where no real-world physics is involved: tenants, sites, users and roles; tokens and certificates (dev CA); protocol messages; upload byte payloads and checksums; UI seed data. Keep it under a `fixtures/synthetic/` folder in the package that uses it, with a one-line header saying it is synthetic. Real data from `docs/inputs/` is required for anything physical or domain-specific: robot model specs, maps and point clouds, sensor captures, launch-sensor descriptors, and thresholds or analysis rules. Never present synthetic data as real.

### 5.3 General conventions

- **Before coding a feature, read its section in `docs/architecture/architecture-design.md` and the related ADR** (the matching section of this file is a summary). If the change alters a decision in §17, write or update an ADR in the same PR (template in `docs/adr/template.md`; supersede, never rewrite, an accepted ADR).
- Keep PRs small and vertical (migration + API + UI + tests for one slice). Update the OpenAPI/protobuf contract first, then the implementation.
- Every new table: `tenant_id` (if tenant-owned), RLS policy, indexes for its main queries, and a cross-tenant access test.
- Every new endpoint: JSON Schema on request and response (OpenAPI is generated from Fastify schemas), role check, tenant scope, audit entry for state changes, rate limit where public.
- Every new robot message: add it to the `Envelope` `oneof` with a new field number; never reuse or renumber a field; add a compatibility test.
- Every UI change: tokens only, both themes checked, keyboard reachable, status/severity never colour-only, 4.5:1 text contrast.
- Errors from the REST API use `application/problem+json` (RFC 9457) with a stable `type`, `title`, `status`, `detail` and the request ID. Lists use opaque cursor pagination (`cursor`, `limit` ≤ 1,000) and `updated_since` where incremental sync is needed.
- Timestamps are stored in UTC (`timestamptz`) and displayed in the site's timezone, 24-hour.
- Measured values always carry their unit. Map geometry is in the map frame, metres, PostGIS.
- Logs are structured JSON with request ID, tenant ID and robot ID where relevant — never secrets or personal data.

---

## 6. Tenancy, identity and roles

Hierarchy: **Platform → Tenant (customer) → Site (plant, building) → Robots, maps, routes, missions, places.**

Isolation:
- Database: `tenant_id` + RLS from the session's tenant claim.
- Object storage: prefix per tenant `t/<tenant>/…` (optionally a bucket per tenant); only short-lived signed links leave the platform.
- Robot link: tenant and robot ID from the client certificate; `robot-link` accepts messages only for that robot.
- WebSocket subscriptions are filtered by tenant and site on the server.
- The super admin acts on the platform only (tenants, licences, the sensor catalogue, creating a tenant and inviting its admins); inside a tenant it has only support access (ADR-0031). Its grant lives in PostgreSQL, not in Keycloak, and a platform session never carries tenant authority.
- Super admin support access is time-boxed, needs a reason and appears in the tenant's own audit log (F-40).

Roles are granted per tenant and can be narrowed to sites; one person may hold different roles in different tenants.

| Capability | Super admin | Tenant admin | Site manager | Operator | Analyst | Viewer |
| --- | --- | --- | --- | --- | --- | --- |
| Tenants, licenses, sensor catalogue; assign sensor kits | Yes | – | – | – | – | – |
| Users, sites, integrations | Support access | Yes | Own sites; operator, analyst and viewer only | – | – | – |
| Register robots, attach sensor platforms | Support access | Yes | Own sites | – | – | – |
| Issue robot enrollment tokens (with a second factor) | – | Yes | – | – | – | – |
| Maps, POIs, routes, places, thresholds | – | Yes | Yes | – | Thresholds and radiometric corrections (F-22) | – |
| Request route plans | – | Yes | Yes | Yes | – | – |
| Create and publish routes | – | Yes | Yes | – | – | – |
| Dispatch, pause, stop; edit guide routes live | – | Yes | Yes | Yes | – | – |
| Acknowledge and resolve alarms | – | Yes | Yes | Yes | Yes | – |
| View fleet, live map, reports | Support access | Yes | Yes | Yes | Yes | Yes |
| Integration credentials, export profiles, webhooks | Enable per license | Yes | Own sites, if tenant policy allows | – | – | – |
| Temporary closures on the map | – | Yes | Yes | Yes | – | – |

Non-human identities: **Robot** (client certificate, one robot), **Analysis worker** (service account, named tenants and analysis types), **Integration client** (API key or OAuth client, scoped — §13).

Items a role cannot use are **hidden**, not disabled, in the console.

---

## 7. Robot edge agent and Robot Link

Edge agent modules (on the Jetson):

| Module | Job |
| --- | --- |
| Robot adapter | Talks to the robot through Unitree SDK2 or ROS 2: state, battery, pose, faults, navigation goals. **The only brand-specific module** |
| Mission executor | Holds the current mission or guide route and runs it waypoint by waypoint offline; re-plans a blocked leg on board within the route's deviation policy |
| Sensor runtime | One driver container per sensor named in the descriptor; calls `capture(action, params)` at each POI |
| On-robot analysis | Runs analyzers marked edge-capable |
| Upload queue | Files + manifest on disk; survives restarts; deletes only after platform verification |
| Link client | Keeps the stream to `robot-link` open; keepalives; reconnect with backoff; roaming between APs and Wi-Fi ↔ 4G/5G |
| Config and update client | Pulls descriptors, map bundles and driver images; reports versions |

**Robot Link (phase 1, gRPC).** One long-lived bidirectional stream; every message in both directions is an `Envelope`:

```protobuf
syntax = "proto3";
package humanagi.robot.v1;

service RobotLink {
  // Robot opens and keeps this stream; commands come down the same stream.
  rpc Connect(stream Envelope) returns (stream Envelope);
}

message Envelope {
  string message_id = 1;      // UUID, used for acks and deduplication; may be empty on Pose
  string robot_id = 2;
  string tenant_id = 3;
  uint64 seq = 4;             // per direction, per connection; a connection runs from one Hello to the next
  google.protobuf.Timestamp sent_at = 5;
  string schema = 6;          // e.g. "humanagi.robot.v1"
  oneof body {
    Hello hello = 10;                 // robot → platform, first message after connect
    StateSnapshot state = 11;         // full state after every reconnect
    Pose pose = 12;
    Event event = 13;                 // POI reached, capture done, arrived…
    ResolveRequest resolve = 14;      // robot → platform: a guest's destination query
    RouteDeviation deviation = 15;    // robot → platform: local re-plan or blocked path
    MissionInventory inventory = 16;  // robot → platform: mission files by name and hash
    ClockProbe clock_probe = 17;      // robot → platform: clock round-trip probe
    MapRegistry map_registry = 18;    // robot → platform: where its point clouds are (F-18a)
    Command command = 20;             // platform → robot
    CommandAck ack = 21;              // robot → platform: accepted, rejected, completed
    RoutePatch route_patch = 22;
    Route route = 23;                 // platform → robot: mission or guide route with revision
    ResolveResult resolved = 24;      // platform → robot: destination or candidates
    ClockSample clock_sample = 25;    // platform → robot: answer to a clock probe
    DeliveryOffer delivery_offer = 30; // platform → robot: signed offer of files to pull (F-18a)
    DeliveryAck delivery_ack = 31;    // robot → platform: written or rejected (F-18a)
    // 32–39: config path, reserved by convention
  }
}
```

Rules: robots send a full `StateSnapshot` after every reconnect; telemetry carries `seq`; unacknowledged commands are re-offered only until they expire. The config path carries the offer; the bytes are pulled from `ingest` (F-18a, ADR-0062): a signed `DeliveryOffer` names the files by hash, the robot fetches them with `Ingest.Fetch` and answers with a `DeliveryAck`; `Hello` announces the feature and the signing key IDs the robot holds, and the robot reports a `MapRegistry` after its inventory. `StateSnapshot.progress` counts waypoints; a robot that counts mission steps instead (today's agent behind the shim) sends the optional `completed_steps` / `total_steps` and leaves the waypoint fields at 0 (F-18b).

**Robot status** (activity and connectivity are separate fields): `idle`, `charging`, `inspecting`, `guiding`, `navigating`, `paused`, `error`, `maintenance`; connectivity `online | offline` with `last_seen`. When offline, the UI shows **Offline** + last-seen time in place of the activity (the ninth status chip).

**Phase 2 (MQTT).** An MQTT adapter beside gRPC; a per-robot setting picks the transport; payloads are the same `Envelope`. Topics: `v1/t/{t}/r/{r}/state` (retained; Last Will → offline), `/pose`, `/events`, `/cmd`, `/cmd/ack`, `/config` (retained). Do not build this in phase 1, but do not do anything that would prevent it.

**Position rates**: Wi-Fi/5G 2–5 Hz; 4G 1 Hz default (configurable per tenant); LoRaWAN (phase 2) one ~14-byte position every few seconds to minutes via a network server (e.g. ChirpStack) → MQTT. A 1 Hz trail is stored for replay.

---

## 8. Sensors (descriptor-driven)

New sensors are added by **descriptor, not code**. Three levels: **Sensor type** (catalogue, per model) → **Sensor platform type** (set of sensor types + control unit, mount poses) → **Sensor units** (serial or asset tag, calibration metadata) grouped into **sensor kits**; the super admin assigns kits to tenants, and the tenant admin attaches them to robots (F-11).

Descriptors are YAML/JSON validated against `packages/sensor-schema`. Example:

```yaml
# Abridged; the full descriptor is packages/sensor-schema/descriptors/optris.pi-thermal.yaml (F-11)
kind: SensorType
id: optris.pi-thermal
version: "1.0"
vendor: Optris
model: PI 400
unconfirmed: []
source: [docs/inputs/sensors/SOURCE.md]
category: thermal
driver:
  legacy: true          # run by today's robot software; driver images (F-37) give { image: …@sha256:… }
actions:
  - id: capture
    scope: poi
    params:
      thermal_range: { type: enum, values: [M20-100, 0-250, 150-900], default: 150-900 }
      emissivity:    { type: number, exclusiveMin: 0.01, max: 1.0, default: 0.95, outOfRange: clamp }
      frames:        { type: integer, min: 1, max: 20, default: 1, outOfRange: clamp }
outputs:
  - id: radiometric_frame
    dataKind: thermal_image
    unit: degC
    cardinality: { min: 1, max: 20 }
    viewer: thermal
  - id: max_temp
    dataKind: scalar
    unit: degC
    thresholdable: true
    cardinality: { min: 1, max: 1 }
    viewer: value
analysers: []
```

A capturing slot's task is its sensor type's single POI action (descriptor validation refuses a second one); capture settings change its parameters per POI and are versioned with the map (ADR-0061; F-15d).

Existing data kinds: `image`, `thermal_image`, `audio`, `spectrum`, `acoustic_map`, `scalar`, `time_series`, `point_cloud`, `detections`, and `file` (download only, F-11). A new sensor using these needs only a descriptor and a driver container. A new data kind needs a console viewer and, if analysed on the platform, an analyzer.

---

## 9. Maps, map editor and live position

Localization is solved **on the robot** (SLAM on its LiDAR map, GPS outdoors, or both). A person imports the robot's point cloud (binary PCD) and pose graph in the console; a worker verifies the cloud and derives a 2D **display grid**, which nothing plans on and grid-based checks only warn about (ADR-0047, ADR-0049; F-13). One Map is one coordinate frame: the editor publishes its versions, a robot's changed graph on the same cloud comes back as a robot review onto the draft (ADR-0053), and a re-map creates a new Map that replaces the old one, behind a gate that lists the zones, docks and notes left behind (ADR-0056; carry-over by registration is a later item). Version numbers count per site across all its Maps and only grow. Warn when a robot is localized on a different version than its route.

Position messages carry map-frame (x, y, heading, map version, confidence) or geographic (lat, lon, heading, accuracy) coordinates.

**Map editor** (site managers): 2D, deck.gl editable layers in map-frame metres over the occupancy grid; geometry stored in PostGIS.

| Layer | Geometry | Robot effect |
| --- | --- | --- |
| Base map | Point cloud and a derived display grid; clean-up brush creates a derived base version | Display (planning only from a grid of trust `planning`, ADR-0049) |
| Virtual walls | Polylines | Keep-out mask |
| No-go zones (ATEX, restricted) | Polygons, optional schedule | Keep-out mask |
| Speed zones | Polygons with max speed | Speed mask |
| Waypoints and route graph | Points and edges (direction, cost, stop/pass-through) | Followed when navigating |
| POIs | A route node (position, stop heading) + asset name + aim: ordered steps of body pitch, gimbal pan/tilt and capturing slots (ADR-0057; F-15b) + capture settings per capturing slot (ADR-0061; F-15d) | Stop at the node and capture |
| Docks and home positions | Point with orientation | Charging, returning |
| Meet & Greet places | Point or area with aliases | Guide destinations |
| Temporary closures | Edge or area with expiry (operators) | Enforced immediately, no new version |
| Notes | Text | None |

Tools: select, move, rotate, vertex edit; draw points, polylines, polygons, rectangles, circles; snapping (grid, walls, vertices); measure; copy/paste; multi-select; per-layer visibility and lock; undo/redo; shortcuts; properties panel; search.

**Until signed bundles (F-15a; ADR-0053, ADR-0054).** Published versions are generated graph files with the platform's stamp, given to one robot at a time with its own node-id window (the latest handover is the robot's "Version given"; a route dispatch's graph file uses the version's reserved window and is not a handover, and the robot's latest written delivery is its "Version on robot", F-18a). Speed zones compile into the file's `edge_settings`; walls and no-go zones block any graph edge or node they cross; off the graph and on a path's first hop the robot is not limited, and the editor says so. Docks are a role on a route node; node 0 is the recovery home. Node height comes from a multi-level ground index built with the display grid. POIs (F-15b) are not in the graph file: a POI-only publish changes only the stamp.

**Validation before publish** — errors block: edges crossing walls/no-go/occupied cells; features in occupied or no-go space; unreachable POIs or graph islands; self-intersecting zones; places without a waypoint; repeated POI names, aim steps with an unknown slot or a missing gimbal, gimbal angles outside confirmed limits. Structural findings (islands, a missing node 0, repeated names) block unless the draft's base version has them and the person acknowledges them (ADR-0055). Warnings only: passages narrower than a robot footprint; POIs near zone edges; every grid-based check while grids are `display` (ADR-0049); POI angles outside unconfirmed limits, unconfirmed gimbal mounts, POIs without an aim, a POI's node moved or turned since the base version (F-15b).

**Workflow**: Draft (one editor at a time, autosaved, admin can take over) → Validate → Publish (new version + change note) → Compare/roll back (diff any two versions; rollback = republish). All audited.

**Sync to robots**: each version compiles to a **signed map bundle** (occupancy grid once a grid of trust `planning` exists, keep-out mask, speed mask, route graph, POIs, docks, version, checksum), pushed over Robot Link; robots verify, load and acknowledge; the console shows each robot's version (target ≤ 1 min for online robots). A robot on an older version cannot be dispatched on a route that needs a newer one. Mid-mission robots switch at mission end, except new walls/no-go zones, which apply immediately after operator confirmation.

---

## 10. Route planner (D-24)

A separate **Route planner** workspace (Routes in the side navigation; under Missions once F-18 adds it) on the **same map canvas** as the map editor. Map layers are read-only there, with "Open in map editor". Operators and site managers plan; maps stay the site's world model.

Planning flow: choose site, map version, robot model (footprint, max speed, step height), start and end dock → select POIs (click, lasso, list, tag, or copy a route) → **Auto-plan** → review (route line with arrows, numbered stops, distance and time per leg, total, battery with reserve, speed zones, warnings) → adjust (add via-points on a leg, reorder stops (list or drag), lock legs, Re-plan unlocked; each change looks up only affected legs; undo/redo; compare with any published version; stop heading read-only; stop/pass-through in F-18, corridor width per leg in F-19) → validate → publish route version → dispatch now or schedule.

Route validation = map editor checks + every leg clear of keep-out areas and closures + every POI reachable at its approach pose + battery reserve kept + inside time window.

**Planning engine** (`worker`, plan-only slots (ADR-0050, ADR-0058); travel tables stored per map version):
1. Planning space: route graph where defined; else a cost grid from a grid of trust `planning` inflated by the footprint (with display grids, the route graph only; ADR-0049). Keep-out forbidden; speed zones add cost; closures removed.
2. Stop order: minimise total time with fixed first/last stops, time windows, required order, charging stop when below reserve — **OR-Tools** routing solver.
3. Paths: **A\*** between consecutive stops to each POI's inspection pose, smoothed inside the corridor.
4. Estimates: time from speed limits + capture durations; energy from the robot model profile.
5. Output: a `RouteVersion` (ordered stops and tasks, path per leg, corridor width and speed per segment, time and energy estimates, validation report, deviation policy).

Targets: ≤ 5 s for 100 POIs, ≤ 1 s to re-plan an edited leg (to confirm), on the minimum self-hosted server (§18). The same engine plans Meet & Greet routes and re-plans around closures.

**Phase 1 engine** (F-16, ADR-0058; until a grid of trust `planning` exists, steps 1–5 are interim): the published route graph only; time per hop from the compiled `edge_settings` speeds, else the version's assumed speed; blind edges cost 2× and warn; one-way edges kept. Each version has travel tables (`route_travel_tables`: least cost, time, next hop, the robot's BFS parent per pair, arcs), built by the `routes.tables` job at publish, at import, on demand and by a backfill. A leg is a node-id list with **anchors** where the robot's own BFS would leave it (F-18 sends one navigate per anchor). Stop order: Held–Karp up to 12 POI stops, OR-Tools above; unreachable POIs dropped with reasons; outcomes `ok`, `ok_with_warnings`, `infeasible`; energy and capture time `null` (input 4). Two kinds of request: **leg lookups** (`GET …/map-versions/{n}/route-leg`, synchronous in `api` from the stored tables) and **plans** (`POST …/route-plans` → `202 { planId }`; a `plan.route` job on `WORKER_PLAN_SLOTS` plan-only slots polling every 200 ms, killed after 15 s and never retried; the `routes.plans_sweep` loop closes plans whose job ended without a result; `site.route_plan.finished` live event). A plan is a proposal on the site's current version, not a route version (F-17a copies it).

**Routes and validity** (F-17a, ADR-0059): a route has at most one leased draft (the F-15a lease, shared) and immutable versions r1, r2, … that store the server's legs, the map version and engine version, and the plan they came from; publish recomputes every leg on the current version and refuses when nodes or anchors differ. Tenant admins and site managers publish (`routes.edit`); operators plan only. A route version's **validity** on any later map version of the same Map is computed in `api` on first read and stored once per (route version, map version, engine version): it walks the stored legs on that version's travel tables (hops in direction, blind status, `anchorsOf` over the stored nodes, stops, docks and POIs in place); a speed-only change stays `valid` with a note; `evaluating`, `tables_unavailable`, `map_replaced` and `no_map` are worked out, never stored. F-18 dispatches only on `valid` for the robot's handover version. Tasks on POIs are F-15d.

**Route editing** (F-17b, ADR-0060): a **via-point** is a route-graph node in its leg's joined node list (the least-cost pieces through each via-point, joined; anchors and time over the whole list, `legVia`/`leg_via`), so nothing new reaches the robot and validity needs no new rule; it is a preference, not a barrier (on-board recovery may miss it; keeping out is a no-go zone). A **lock** keeps a stop right after the one before it (flags on each stop: `locked`, `via`; the end leg's `end.locked`/`end.via`, `endLocked`/`endVia`, `end_locked`/`end_via`); adding a via-point locks its leg. "Re-plan unlocked" merges each chain into one unit (weight = stops) before Held–Karp or OR-Tools; a chain that cannot be driven is left out whole (`chain_dropped`) and stays in the draft; pairs with locks are refused; the engine version is unchanged and `engine.chains` guards against an old worker. One lock rule (`applyEdit`): an edit that changes either end of a locked leg unlocks it and drops its via-points, with a notice and undo. The draft records `viaMapId`; after a re-map locks and via-points are cleared. Undo/redo over intent; compare with any published version.

**Transfer**: dispatch sends a signed mission package (route version, map version, deviation policy) over Robot Link. If the robot lacks that map bundle, send it first; do not dispatch until confirmed. **Until the native agent (F-18a, ADR-0062)**: a Dispatch on a published route version (`robots.command`) checks the robot (online, delivery-capable shim, signing key, model, sensor kit, not busy, the Map's point cloud in its registry) and the version (`valid` on the site's current version), compiles the legacy mission file (`relocate` at node 0, one `navigate` per anchor, `measure` with the POIs' effective capture settings and converted aims, the thermal range chosen at dispatch) and delivers it with the current version's graph file; `robot-link` sends the dispatch command once the robot has written both. The run is created at dispatch and ends `failed` with a reason on explicit evidence only.

**On-robot re-planning** (deviation policy defaults, to confirm):

| Situation | Online | Offline |
| --- | --- | --- |
| Small obstacle inside the corridor | Local planner steers around; route unchanged | Same |
| Leg blocked > 20 s | Re-plan leg on board within detour limit (2× leg length or +50 m); apply and report `RouteDeviation`. Wait for operator where policy requires approval (e.g. ATEX) | Re-plan within limit and continue; record deviation |
| No path within limit | Ask platform: re-plan with fleet knowledge, or operator chooses skip / wait / return | Inspection: skip POI with reason, continue. Meet & Greet: tell guest, return to reception |
| Link lost | — | Continue route; record everything |
| Battery below reserve | Nearest dock, shortest safe path | Same |

**Revisions**: robot changes create a local revision (e.g. `r3.L1`) for the current run only. Platform patches name their base revision; a robot on a newer local revision rejects with its current revision and position, and the platform re-plans from there. On reconnect, the robot uploads the as-driven path, deviations and blocked spots with LiDAR snapshots; the console shows them and proposes closures/map changes for a person to accept.

---

## 11. Inspection missions, upload and data integrity

- **Route**: ordered stops with POIs, planned on one map version and valid on later versions as recorded (ADR-0059); planned and versioned in the route planner.
- **POI**: asset/location at one route node + aim steps (ADR-0057) + one inspection task per capturing slot (ADR-0061; F-15d). Verified captures are linked to POIs once by a worker sweep from `poi_ref` (grammar in `packages/shared/src/manifest/`): `poi:<uuid>`, `node:[<graph id>:]<n>` in the version given to the robot (else the version current then), or a node name; unmatched captures record a reason (F-15b).
- **Inspection task**: implicit per capturing slot, identified by (POI id, slot) (ADR-0061; F-15d): the sensor type's single POI action + params (descriptor defaults; site managers and tenant admins change them per POI in the map draft as capture settings; the draft keeps changed values, each published version stores changed values, effective values and the descriptor version; the thermal range is a run setting, F-18) + analysis location (robot, platform CPU, GPU worker, external worker) and thresholds per output (analysts, outside map versions, F-22).
- **Mission run states**: `Planned → Dispatched → Running ⇄ Paused → Completed | Aborted | Failed`. F-18a writes them for route dispatches (`mission_status`, moved forward by `robot-link` from what the robot reports, with a reason when a run fails or is aborted); `Planned` waits for F-18c's schedules, and runs a robot starts itself have no mission status.
- **POI states**: `Pending → Captured → Uploaded → Analysed → Reviewed`, or `Skipped` with a reason. F-18b works them out on read for dispatched runs from what the robot uploaded and how the run ended, never stored (ADR-0063): `Skipped` only from the robot's own record (rule 6); a POI without a capture is otherwise Not started, Not captured, Progress unknown or, for a shim run that sent nothing, On robot, each with its reason.

Data lifecycle: capture + manifest entry (run, POI, task, sensor unit, time, pose) → optional on-robot analysis → disk queue → upload (the run manifest before the files it lists; files in **chunks of up to 1 MiB** on `Ingest.Upload`, separate port from control) → ingest (chunk/file checksums, manifest schema, write object + metadata, record each verified capture as ready for analysis in the same transaction; the job queue turns these into jobs, ADR-0046) → platform analysis (measurements to TimescaleDB, outputs to object storage) → thresholds, alarms, report when all POIs are analysed.

```protobuf
service Ingest {
  // One stream per file; one ack per chunk; final ack after verification.
  rpc Upload(stream Chunk) returns (stream ChunkAck);
}
message Chunk {
  string run_id = 1;
  string file_id = 2;   // from the run manifest
  uint32 index = 3;
  bytes data = 4;       // up to 1 MiB
  bytes sha256 = 5;
  bool last = 6;
  bytes file_sha256 = 7;  // last chunk; any chunk for an early VERIFIED
  uint64 file_size = 8;   // as file_sha256
}
```

Integrity chain: SHA-256 per chunk (acked individually once durably stored; resume from last ack), per file; the manifest is a file on `Ingest.Upload` under the `manifest.` prefix, sent before the files it lists, append-only; the run checksum is the SHA-256 of the final manifest; schema validation of every manifest entry; storage verified by a full read-back; robot deletes only after "verified"; `upload_chunks` rows exist while a file uploads and are deleted when it is verified; `captures` and the run's manifests show what a robot still owes. Each chunk is answered `RECEIVED` or `REJECTED` with a reason; the last chunk is answered `VERIFIED` after read-back, and any chunk of a file already verified is answered `VERIFIED` without storing it again (`packages/proto/README.md`, "Uploads"; ADR-0005 amendment).

---

## 12. Analysis, thresholds, alarms, reports

| Where | Example | Results arrive |
| --- | --- | --- |
| On the robot | Thermal hotspot detection; PPE model | With the upload |
| Platform CPU worker | Vibration spectrum; acoustic leak localization; thermal statistics | Written by the worker |
| Platform GPU worker (optional) | Object and PPE detection on high-resolution images | Written by the worker |
| External worker | Partner or customer models | Posted through the Worker API |

**Jobs** (our job tables, ADR-0050): enqueue in the producer's transaction → claim with lease → process → results written in one transaction that completes the job; 3 retries with exponential backoff → dead jobs, kept and shown to admins (F-20); one queue per job type (CPU, GPU, plan, export, report). Each worker slot has its own queues, poll, client and limits: plan slots claim only `plan.route`, kill a child after 15 s and never retry (F-16, ADR-0058).

**External worker protocol**: `job.expected` at dispatch (tenant, analysis type, count, ETA) → `job.ready` with job ID and short-lived input links → claim (lease with timeout) → post results with confidence, or failure → unclaimed/expired jobs return to the queue ("waiting for analysis"). Notices by webhook or polling: `GET /v1/jobs?state=ready`, `POST /v1/jobs/{id}/claim`, `POST /v1/jobs/{id}/result`.

**Thresholds** per thresholdable output per POI: warning and alarm levels (high, low or both) with hysteresis; rate of change vs previous run; deviation from the POI's own baseline (e.g. median of last 10 runs). The UI never upgrades or downgrades a severity.

**Alarm lifecycle**: `Raised → Acknowledged → Assigned → Resolved → Closed`, each step with user and comment. Severities: Critical, Alarm, Warning, Info. Phase 1 notifies in-app and by email, with escalation when not acknowledged within the site's set time.

**Reports**: mission report (every POI with captures, values, threshold status, new alarms) as a web page and as PDF rendered by headless Chromium from the same page; asset history; CSV export.

---

## 13. Customer data integration (D-21, D-22)

**Push — export profiles** (`exporter`): destinations Amazon S3 / S3-compatible, Azure Blob / ADLS Gen2, Google Cloud Storage. Prefer federated access (AWS IAM role via STS + external ID; Azure managed identity/service principal; GCP workload identity federation); stored secrets are encrypted and never shown again; "Test connection" writes and deletes a probe object before saving. Scope (sites, robots, data types: raw captures, analysed results, measurements, alarms, missions, positions, maps). Triggers: run analysed (default), run uploaded (raw files), hourly (positions, alarms), manual backfill. Formats: Parquet (default), CSV, NDJSON. Privacy: face blurring before export; PPE images excluded unless enabled.

```text
<customer prefix>/humanagi/v1/
  site=<site_id>/
    missions/date=YYYY-MM-DD/part-<run_id>.parquet
    measurements/date=YYYY-MM-DD/part-<run_id>.parquet
    alarms/date=YYYY-MM-DD/part-<batch_id>.parquet
    positions/date=YYYY-MM-DD/hour=HH/part-<batch_id>.parquet
    captures/date=YYYY-MM-DD/run=<run_id>/<poi_id>/<capture_id>.<ext>
    manifests/date=YYYY-MM-DD/<run_id>.json
  _schemas/v1/<table>.json
```

Delivery: at-least-once with stable object names (re-delivery overwrites); data files first, **manifest last** (lists every file with size and SHA-256); retries with backoff up to 24 h, then failed + admin alert; delivery log per run with re-send.

**Pull — Data API** `/data/v1` (inside `api`, own auth plugin and rate limiter; read-only): sites, robots, missions/runs, POIs, captures (with signed file links), measurements (filter by site, robot, POI, output, time), alarms, positions, maps (GeoJSON). Incremental sync with `updated_since`, stable opaque cursors and tombstones for deletions; pages up to 1,000; bulk `POST /data/v1/exports` (async, Parquet/CSV). `429` + `Retry-After` over limit; request ID on every response. OpenAPI 3.1 published with Python and TypeScript examples; sandbox tenant.

**Webhooks**: `run.completed`, `run.analysed`, `alarm.raised`, `alarm.resolved`, `export.delivered`; HMAC-SHA256 over timestamp + body; event ID for dedup; retries; delivery log.

**Integration credentials**:

| Type | Use | Auth |
| --- | --- | --- |
| API key | Scripts, simple server-to-server | `Authorization: Bearer hfk_live_…` |
| OAuth 2.0 client (recommended) | Enterprise data platforms | Client credentials via Keycloak; 15-min access tokens |
| Webhook signing secret | Verify webhooks | HMAC-SHA256 header |

Scope: sites; listed robots or "all robots in these sites, including future ones"; data types; optional start date. Read-only by default (acknowledging alarms is an explicit extra permission). Mandatory expiry (≤ 12 months default policy), optional IP allowlist, rate-limit tier. Lifecycle: create (secret shown once; Argon2id hash + visible prefix) → rotate (overlap window, 7 days default) → revoke (≤ 60 s everywhere; OAuth tokens revoked too) → expire (reminders at 14 and 3 days; suspend/resume). Audit every change plus a daily access summary; alert on anomalies (volume spikes, new source networks).

---

## 14. Meet & Greet

The platform owns the directory and route graph; speech and dialogue stay on the robot or a separate voice service — the platform only receives the resolved intent.

- **Places** (rooms, desks, reception, lifts) linked to waypoints, with aliases; **People** (name, aliases, default place; calendar lookup in phase 2); **Route graph** (edges with cost; temporary closure of edges/nodes; stop or pass-through waypoints).
- Flow: robot sends `ResolveRequest` (e.g. `go_to {query: "meeting with Jane Doe"}`) → platform fuzzy-matches people and places → returns a destination or 2–3 candidates → plans the cheapest open path (route planning engine) → sends a `Route` with revision → robot reports segment and ETA → `arrived` → home or next guest in the queue.
- Live changes (skip a stop, pass through, insert a waypoint, change destination, close an edge): platform re-plans from the current segment and sends a `RoutePatch` with the next revision, which the robot acknowledges before following.
- Privacy: no faces or voice stored by default; only the resolved request, route and outcome are logged.

---

## 15. Data model and storage

PostgreSQL 17 + TimescaleDB + PostGIS. About thirty core entities:

| Entity | Key fields | Belongs to |
| --- | --- | --- |
| Tenant | name, license tier, retention policy, storage tier, data region, email domains | Platform |
| Site | name, timezone, address, escalation contacts | Tenant |
| Person | Keycloak subject, name, email | Platform |
| Membership | person, status (invited, active, suspended); invitation ID, invited until, invited by, account created, code voided (F-31) | Tenant |
| RoleGrant | person, role, optional site; requires a Membership | Tenant |
| PlatformGrant | person, role (super admin); created only by the bootstrap command (ADR-0031) | Platform |
| ConsoleSession | session ID hash, person, authority (platform or tenant), tenant and organization alias, Keycloak session ID, second-factor time, deadlines; verified claims only, no tokens (ADR-0039) | Platform |
| PersonSettings | person, theme, nav collapsed | Platform |
| Robot | display name, model, serial, role (inspection/guide), current certificate, legacy name, retired | Site |
| RobotModel | code (GO2-W, A2-W, G1…), footprint, max speed, step height, energy profile (to confirm, input 4), product image | Platform catalogue |
| RobotCertificate | serial, fingerprint, validity, issued for token; ended (superseded, revoked or retired), by whom; at most one current per robot | Robot |
| RobotPresence | connected, online lease, last seen, activity, paused, run, error, battery, link type and signal; supported and allowed commands, error reason and message, maintenance reason, charging, mission name and progress (F-10); delivery feature and signing key IDs from `Hello` (F-18a); agent kind from `Hello` and the progress unit, waypoint or step (F-18b); written by `robot-link` (F-08) | Robot |
| EnrollmentToken | secret hash, expiry, issued by, cancelled, used, bound public key | Robot |
| SensorType, SensorPlatformType | descriptor (versioned JSON, immutable versions, release or operator origin) | Platform catalogue |
| SensorUnit, SensorPlatformUnit | vendor, serial or asset tag, calibration metadata; kit label, slots, current holder | Platform |
| SensorPlatformAssignment | sensor kit, period, snapshot | Tenant |
| SensorAttachment | assignment, robot, period, detach reason | Tenant |
| Map, MapVersion | one coordinate frame (robot map and graph ids, current version, replaced by); version numbered per site, origin, graph file, header, `edge_settings`, warnings (F-13) | Site |
| MapBase, MapGrid | the point cloud as uploaded (SHA-256, size, bounds); the derived display grid (trust, parameters, warnings) | Map |
| MapImport | state, files and hashes, failure reason, the request's audit sequence | Site |
| Waypoint, Edge, Zone | geometry, kind, stop/pass-through, open/closed; F-13's route graph (`route_nodes`: robot node ids, PointZ, quaternion, neighbours, dock; `route_edges`: length, direction, cost factor, the edge's own `blind` and `speed`; compiled speeds are in `map_versions.edge_settings`) | MapVersion |
| POI | asset name, inspection pose, tags | MapVersion |
| MapBundle | map version, keep-out and speed masks, checksum, signature, robot acks | MapVersion |
| TemporaryClosure | edge or area, reason, expiry, created by | MapVersion |
| MapZone, MapNote | F-15a: a published version's zones (kind wall, no-go or speed; geometry; speed limit; optional height band; name) and notes; dock roles live on `route_nodes` | MapVersion |
| MapVersionExtras | F-15a: a version's unknown graph-file keys, in file order, written back into generated files; insert-only | MapVersion |
| MapDraft | F-15a: one per Map; the working document (jsonb), revision, base version, holder, lease and fencing number, state (editing, publishing, closed) | Map |
| MapPublish | F-15a: a publish request: the parked file and rows, the site's version when requested, acknowledgements, state, failure reason | Map |
| MapHandover | F-15a: a version given to a robot (export or accepted review) with its node-id window; the latest is the robot's base; append-only | Map + Robot |
| RobotReview | F-15a: a robot's changed graph file, its base version and source, state (proposed, accepted, dismissed, superseded, expired); bytes cleared when resolved | Map + Robot |
| MapPoi | F-15b: a POI's placement in a published version (`map_pois`): stable POI id, route node (one POI per node), site, name, sensor platform type and major, aim steps; F-15d: capture settings per capturing slot (`tasks`: action, changed values, effective values, descriptor version; ADR-0061); append-only | MapVersion |
| PoiLink | F-15b: a verified capture's link to a POI (`poi_links`): POI and version, or none; method (POI id, node in the version given, node in the version current then); reason when unmatched; written once by a worker sweep | Capture |
| Route, RouteVersion | F-17a: a named route per site (`routes`) and its immutable versions (`route_versions`): ordered stops (POI and node, with F-17b's lock and via-points per leg), the end leg's lock and via-points (`end_locked`, `end_via`), the server's legs (nodes, anchors, F-16 hops), map version, engine version, robot model, docks, length and time, the plan it came from, note; tasks are on POIs (F-15d), corridor and deviation policy come with F-19 | Site |
| RouteDraft | F-17a: a route's working copy (`route_drafts`): document (with F-17b's locks, via-points and `viaMapId`), revision, the F-15a lease columns, state (editing, closed); no base version | Route |
| RouteValidity | F-17a: a route version's validity on a map version (`route_validity`): engine version, state (valid, needs replan), reasons, notes, travel time; computed on first read and stored once; written only through `app.route_validity_put` | RouteVersion |
| RouteTravelTables | F-16: a published version's travel tables (`route_travel_tables`): engine version, status (ready, too large, failed), node count, the tables (least cost, travel time, next hop, the robot's BFS parent, arcs) or the error code; built by a job, rebuilt when stale | MapVersion |
| RoutePlan | F-16: a plan request and its result (`route_plans`): site, Map, version, robot model, requester, request, state (pending, ok, ok with warnings, infeasible, failed), reason, result, job; deleted 7 days after it finishes | Site |
| RouteDeviation | run, local revision, location, reason, as-driven path, LiDAR snapshot, proposal status | MissionRun |
| InspectionTask | implicit per capturing slot, identified by (POI id, slot) (F-15d, ADR-0061): sensor action and parameters, map-versioned on MapPoi; analysis location and analyzer (F-22) | POI |
| ThresholdRule | output, warning, alarm, hysteresis, rate, baseline | InspectionTask |
| MissionRun | route version, robot, schedule, status, revision, data status; F-18a: origin (robot or dispatch), mission status and reason, ended at, route and map version, thermal range, mission SHA-256, what was sent, dispatched by; F-18b: the robot's agent kind at dispatch | Site |
| Delivery | F-18a: a dispatched run's signed offer (`deliveries`): files (role, name, size, SHA-256), the offer as sent, state (offered, written, rejected, expired), reason, deadline, the dispatch command's ID and request hash, the audit rows it correlates to | MissionRun |
| DeliveryFile | F-18a: a delivered file's bytes (`delivery_files`), once per SHA-256, at most 4 MiB; removed 30 days after the last delivery that names it | Tenant |
| RobotMapRegistry | F-18a: the robot's last reported map registry (`robot_map_registries`): map ID, point cloud file and folder per entry, truncated | Robot |
| Capture | object keys, manifest entry, pose, time, status | MissionRun + POI + task |
| UploadChunk | run, file, index, SHA-256, status, received at | MissionRun |
| AnalysisResult | analyzer, location, worker, outputs, confidence | Capture |
| Measurement *(hypertable)* | time, capture, POI, output, value, unit | AnalysisResult |
| Alarm, AlarmEvent | severity, state, assignee; lifecycle steps | Measurement or Robot |
| Place, Person | aliases, linked waypoint, calendar link (phase 2) | Site |
| GuideRequest | query, resolved place, route revisions, outcome | Robot |
| Command | type, payload, expiry, state, ack time, issued by | Robot |
| TelemetrySample *(hypertable)* | time, pose, battery, activity, link type | Robot |
| RobotStateChange *(hypertable)* | time, connected, site, activity, maintenance, paused, error, run, mission result, progress and its unit (waypoint or step, F-18b), changed fields, gap mark | Robot |
| RobotEvent *(hypertable)* | time (happened), received time and order, previous-boot mark, site, event ID, type, run, node ID and name, capture ID, reason, gap mark | Robot |
| AuditEvent | chain (tenant), sequence, time, actor kind and ID, on behalf of, request ID, action, stage, target, reason, details, previous hash, hash, hash version | Tenant |
| PlatformAuditEvent | the AuditEvent fields without a tenant; one platform chain | Platform |
| AuditHead | chain head (sequence, hash) and verification status | Tenant |
| IntegrationCredential | type, name, prefix, secret hash, scopes, sites, robots, data types, expiry, IP allowlist, status, created by, last used | Tenant |
| ExportProfile | destination, prefix, encrypted credential ref, scope, trigger, format, privacy | Tenant |
| ExportDelivery | run/batch, files, bytes, attempts, status, delivered at | ExportProfile |
| WebhookSubscription, WebhookDelivery | URL, events, signing secret, status; attempts, response code, time | Tenant |

(`RobotModel` fields are to be confirmed with the robot specs, team input 4; listed as an open question in the design document.)

Hypertables: 1-day chunks, compression after 7 days, retention from the license tier (default 12 months), except telemetry samples, robot state changes and robot events, kept 90 days and not compressed (ADR-0052); continuous aggregates for hourly and daily roll-ups. Analysis jobs live in the job tables (ADR-0050) and reference their capture or run; until F-20 relays them (ADR-0046), a verified capture has an `analysis_ready` row.

```text
t/{tenant_id}/
  sites/{site_id}/maps/{map_id}/
    incoming/{import}.pcd                   uploads in progress
    bases/{sha256}.pcd                      point cloud, verified, immutable
    graphs/{import}.json                    graph files as uploaded
    grids/{grid}.png                        display grids
  robots/{robot_id}/runs/{run_uuid}/          {run_uuid}: the platform's run ID (F-12)
    raw/{capture_uuid}                      capture files, one object per capture
    manifests/{seq}.json                    accepted run manifests, in order
    processed/annotated/                    analysed and annotated outputs
    processed/features/
    reports/                                mission report PDF
  staging/{upload_uuid}/{index}             chunks of files still uploading
  backups/                                  (self-hosted only, if chosen)
```

---

## 16. APIs and contracts summary

| Interface | Client | Transport | Examples |
| --- | --- | --- | --- |
| REST API `/v1` | Console, integrations | HTTPS; console: session cookie (backend-for-frontend, ADR-0039); integrations: API keys or OAuth tokens | `GET /v1/sites/{id}/robots`, `POST /v1/missions`, `POST /v1/robots/{id}/commands`, `POST /v1/alarms/{id}/ack`, `GET /v1/sites/{id}/map-versions/{n}/route-leg`, `POST /v1/sites/{id}/route-plans` (F-16), `POST /v1/sites/{id}/routes/{routeId}/versions/{n}/dispatches`, `GET /v1/sites/{id}/runs/{runId}` (F-18a), `GET /v1/sites/{id}/runs/{runId}/progress` (F-18b) |
| Live updates | Console | WebSocket, subscribed per site or robot | `robot.pose`, `robot.state`, `mission.progress`, `guide.progress`, `alarm.raised`, `site.route_plan.finished` (F-16), `site.route.changed` (F-17a), `site.run.changed` (F-18a) |
| Worker API | External workers | HTTPS + service token; webhooks | `GET /v1/jobs?state=ready`, `POST /v1/jobs/{id}/claim`, `POST /v1/jobs/{id}/result` |
| Robot Link | Robots | gRPC, mTLS, robot-initiated bidirectional stream | `RobotLink.Connect` with `Envelope` |
| Upload | Robots | gRPC, mTLS, client stream with acks | `Ingest.Upload`; `Ingest.Fetch` for delivered files (F-18a) |
| Data API `/data/v1` | Customer platforms | HTTPS; API key or OAuth client credentials; read-only | `GET /data/v1/measurements?site=…&updated_since=…`, `GET /data/v1/captures/{id}/file`, `POST /data/v1/exports` |
| Webhooks (out) | Customer systems | HTTPS POST, HMAC-SHA256 | `run.analysed`, `alarm.raised`, `export.delivered` |

Internal live events in phase 1 use PostgreSQL `LISTEN/NOTIFY` (payload = IDs only; large data in tables); keep event publishing behind one internal interface so the phase 2 broker can replace it. The console must reload state on WebSocket reconnect — live events are best-effort.

---

## 17. Decision log (D-01 … D-39)

| ID | Decision |
| --- | --- |
| D-01 | Docker Compose for every install in phase 1; optional Helm chart in phase 2–3 |
| D-02 | One host per install in phase 1; warm standby (manual `humanagi promote`) in phase 2 |
| D-03 | The robot always opens the connection |
| D-04 | Robot link: gRPC in phase 1, MQTT in phase 2, same protobuf envelope |
| D-05 | Upload: gRPC chunked stream, SHA-256 + ACK per chunk, run checksum |
| D-06 | Commands: ID, expiry, ack, revision; Stop is a software stop request |
| D-07 | Console: React + TypeScript, Vite, static files on Nginx |
| D-08 | Backend: one Fastify API (TypeScript) for console, workers and integrations |
| D-09 | PostgreSQL 17 + TimescaleDB + PostGIS; row-level security |
| D-10 | Job queue in PostgreSQL tables of our own (ADR-0050); 3 retries with backoff; dead jobs kept |
| D-11 | Live events: LISTEN/NOTIFY in phase 1; MQTT broker in phase 2 |
| D-12 | Object storage via S3 API; RustFS 1.0 bundled, pinned, pilot-validated (SeaweedFS fallback) |
| D-13 | Identity: Keycloak (OIDC, SSO, MFA), roles from day one |
| D-14 | Multi-tenancy: tenant and site on every record, enforced by RLS |
| D-15 | New sensors by descriptor, no platform code change (POI capture settings per sensor slot: ADR-0061) |
| D-16 | Inspection review in the console; Grafana only for ops (phase 2) and engineering (phase 3) |
| D-17 | Heavy vision on an optional GPU worker |
| D-18 | No fixed robot limit; retention and storage per license tier |
| D-19 | Localization on the robot; Wi-Fi/4G/5G; LoRaWAN in phase 2 |
| D-20 | ROS 2 network isolated; edge agent is the only bridge |
| D-21 | Customer data by push export and a read-only Data API |
| D-22 | Integration credentials scoped, expiring, rotatable, revocable within 60 s |
| D-23 | Map editor; versioned, signed map bundles enforced on robots (display grids and legacy import: ADR-0047, ADR-0049; the editor before bundles: ADR-0053 to ADR-0056) |
| D-24 | Route planner workspace on the shared map canvas; platform plans globally, robot re-plans locally within a deviation policy (route versions and validity across map versions: ADR-0059; via-points and locked legs: ADR-0060; mission delivery behind the shim: ADR-0062) |
| D-25 | Monorepo layout and tooling: pnpm workspaces and catalog, Node 24, TypeScript 6.0, dbmate forward-only migrations, pinned images, `tools/` repository checks in CI |
| D-26 | One shared Keycloak realm; each tenant is a Keycloak Organization; token organization → tenant → RoleGrant check → RLS |
| D-27 | Per-install robot CA (offline root), one-year robot certificates by enrollment, revocation ≤ 60 s; separate signing and master keys (the signing key signs delivery offers, reaching robots at enrollment: ADR-0062) |
| D-28 | Outbound access by per-container allow-list: only `exporter` and `keycloak`, each to configured targets |
| D-29 | Robot protocol v1: fixed Envelope and field numbers; existing messages carried over where clean, replaced with a recorded reason where they fail the inputs check; today's agent reaches the platform through a robot-side shim; fields 30–39 for the config path (ADR-0041; deliveries at 18, 30 and 31: ADR-0062) |
| D-30 | TLS 1.3 with certificate verification on every internal hop; per-install internal service CA |
| D-31 | The super admin acts on the platform only; the grant lives in PostgreSQL; a platform session needs the stated intent and the grant; one authority per session |
| D-32 | MFA by API-driven step-up for the super admin and tenant admin: a second-factor sign-in or an immediate step-up; the API keeps the factor's age; admin routes declare it |
| D-33 | Invitations: a link without a secret plus a one-time code (a Keycloak temporary password) shown once; one expiry on the membership; codes only for unused accounts owned by the tenant; email domains per tenant; site managers invite operators, analysts and viewers on their own sites |
| D-34 | Tenant provisioning across Keycloak and PostgreSQL by one resumable service in a one-shot container; bootstrap commands; a tenant is usable only when `active` |
| D-35 | Audit log: one hash chain per tenant plus a platform chain, written only by database functions in the same transaction as the change, anchored outside the database; Keycloak's own events stay in its event store |
| D-36 | Keycloak realm configuration applied by an idempotent TypeScript script on every install and upgrade, with its own admin client; it owns named objects only |
| D-37 | Database roles: schema owner and tenant role never log in; tenant tables reachable only through one entry point that switches to the tenant role and sets the tenant per transaction; policies fail closed |
| D-38 | Console components: shadcn/ui on Base UI, styled with Tailwind on per-role hf- token names; reserved colours only in tones.ts; Storybook with axe in both themes |
| D-39 | Console session: the API is the OIDC client (backend-for-frontend); an httpOnly session cookie; the session stores verified claims only, never a token |

---

## 18. Deployment and operations

- One `docker-compose.yml` + `.env` per install, signed images; profiles `gpu`, `monitoring` (phase 2); the `nginx` image contains the console build.
- The `humanagi` tool: `install` (generates unique credentials, incl. RustFS keys; prepares the RustFS volume for UID 10001), `upgrade` (pull images → migrations as one-shot container → restart), `backup`, `restore` (tested at every release), `status`, `logs`; `promote` in phase 2. Field engineers never edit Compose files; all config lives in `.env` (maps 1:1 to Helm values later).
- Every container: health check, `restart: unless-stopped`; systemd starts the stack at boot. Service restart < 60 s.
- Minimum self-hosted server: 4 vCPU x86_64 (2020 or later), 16 GB RAM, 200 GB SSD, running the whole phase 1 stack; also NFR-22's reference hardware (F-16).
- Backups: pgBackRest nightly base + continuous WAL (RPO ≤ 15 min, to confirm); nightly object-store copy to a customer-chosen location; restore on a new host within one working day (to confirm).
- Licensing: signed license file (robots, sites, modules, retention, storage tier), checked offline. Online installs pull from our registry; air-gapped installs import an offline bundle.
- Supply chain: signed images, SBOM per release, dependency scanning in CI.
- RustFS: pin 1.0.x; run the pilot test suite (multipart, per-part checksums, versioning, lifecycle, backup, restore, upgrade) for every update.
- Development: same images with a Compose override for hot reload (Vite dev server, `tsx watch`).

---

## 19. Non-functional targets

| ID | Target |
| --- | --- |
| NFR-01 | Console first load < 3 s on site LAN (static files, code splitting; set a bundle budget in CI) |
| NFR-02 | Robot status on screen ≤ 5 s after the robot reports it |
| NFR-03 | Command reaches robot ≤ 1 s on site LAN when connected |
| NFR-04 | Patrol data analysed ≤ 15 min after upload completes |
| NFR-05 | No fixed robot limit per site |
| NFR-06 | Retention per license tier (default 12 months, 10 TB); telemetry samples, robot state changes and robot events 90 days (ADR-0052) |
| NFR-07 | No silent data loss |
| NFR-08/09 | RPO ≤ 15 min, RTO one working day (phase 1, to confirm) |
| NFR-10 | 99.5% monthly availability (phase 2, our cloud) |
| NFR-11 | Service restart < 60 s |
| NFR-12 | TLS 1.3; mTLS for robots |
| NFR-13 | Every request checked for user, role, tenant |
| NFR-14 | Tamper-evident audit log, ≥ 12 months |
| NFR-15 | No breaking contract change without a new major version |
| NFR-16 | ROS 2 unreachable from any network |
| NFR-17 | Jobs survive restarts |
| NFR-18 | Export delivered ≤ 15 min after a run is analysed (to confirm) |
| NFR-19 | Credential revocation ≤ 60 s (database-outage exception for connected robots: ADR-0045) |
| NFR-20 | Data API p95 < 500 ms per page (to confirm) |
| NFR-21 | Map change reaches online robots ≤ 1 min |
| NFR-22 | Auto route planning ≤ 5 s / 100 POIs; leg re-plan ≤ 1 s (to confirm), on the minimum self-hosted server (§18), end to end at the 95th percentile |
| NFR-23 | Robot never enters keep-out offline; deviations reported ≤ 1 min after reconnect |

---

## 20. UI design system (current)

The console's single job: **an operator must know, at a glance from across a control room, which robot needs them and why.**

### 20.1 Principles
1. **Status first.** Robot state and alarm severity have fixed colours, icons and words everywhere (screens, maps, reports). Nothing else borrows them.
2. **Two equal themes, never mixed.** Dark is the default (24/7 control rooms, wall screens). Light is a complete theme (offices, printing). Each user picks a theme; every screen, including reports, renders fully in the chosen theme. Every component and contrast check works in both.
3. **Calm until it matters.** Neutral surfaces, one accent colour for interaction, colour spent only on state.
4. **Numbers are data.** Values, coordinates, IDs and timestamps in **Roboto Mono** with tabular figures and units.
5. **Say what the robot will actually do.** Mission-level verbs; never imply more control or safety than the robot provides.

### 20.2 Typography
- **Roboto** (400, 500, 600, 700) for UI; **Roboto Mono** (400, 500) for data. Self-host the font files in the console build (air-gapped installs cannot reach Google Fonts).
- Base size 14px (dense console).

| Style | Font | Size / line | Weight | Use |
| --- | --- | --- | --- | --- |
| display | Roboto | 32 / 40, −0.01em | 600 | Page title on fleet overview and reports; once per page |
| h1 | Roboto | 24 / 32 | 600 | Robot or mission page title |
| h2 | Roboto | 18 / 26 | 600 | Panel and section titles |
| h3 | Roboto | 15 / 22 | 600 | Card, POI and alarm titles |
| body | Roboto | 14 / 20 | 400 | Default UI text |
| body-strong | Roboto | 14 / 20 | 600 | Emphasis, button labels |
| small | Roboto | 13 / 18 | 400 | Table cells, metadata, helper text |
| label | Roboto | 11 / 16, +0.06em, uppercase | 600 | Field labels, table headers |
| data-xl | Roboto Mono | 28 / 32 | 500 | KPI tiles, headline capture value |
| data | Roboto Mono | 13 / 20 | 400 | Values, coordinates, IDs, serials, timestamps |

### 20.3 Tokens (CSS custom properties)

Theme is set by `data-theme="dark" | "light"` on `<html>`; dark is the default. Product code uses only these variables.

```css
:root, [data-theme="dark"] {
  --bg-canvas:#0A0E13; --bg-surface:#11161D; --bg-raised:#18202A; --bg-overlay:#1F2935;
  --border-subtle:#222C38; --border-control:#687689;
  --text-primary:#E7EDF4; --text-secondary:#A3B0BF; --text-muted:#8693A3;
  --accent:#6B9BFF; --accent-soft:#16264A; --on-accent:#07111F; --focus-ring:var(--accent);
  --status-idle:#8D9AAB; --status-charging:#3DD68C; --status-inspecting:#A48BFF; --status-guiding:#2DD4C4;
  --status-navigating:#4FB3FF; --status-paused:#F2B544; --status-error:#FF5C57; --status-offline:#6B7786;
  --status-maintenance:#D08A55;
  --sev-critical:var(--status-error); --sev-alarm:#FF8A3D; --sev-warning:var(--status-paused);
  --sev-info:var(--status-navigating); --sev-ok:var(--status-charging);
  --map-free:#141B23; --map-unknown:#0A0E13; --map-obstacle:#6F8296; --map-zone-nogo:#FF5C5733; --map-route-done:#3B4757;
  --chart-1:var(--accent); --chart-2:var(--status-guiding); --chart-3:var(--status-inspecting); --chart-4:#C9D3DE;
  --shadow-overlay:0 12px 32px rgba(0,0,0,0.55);
}
[data-theme="light"] {
  --bg-canvas:#F4F6F9; --bg-surface:#FFFFFF; --bg-raised:#F0F3F7; --bg-overlay:#FFFFFF;
  --border-subtle:#E1E6EC; --border-control:#7D8896;
  --text-primary:#0E1620; --text-secondary:#4B5867; --text-muted:#5F6B78;
  --accent:#2457D6; --accent-soft:#E3ECFF; --on-accent:#FFFFFF; --focus-ring:var(--accent);
  --status-idle:#5E6B7A; --status-charging:#0B7A48; --status-inspecting:#6B4FD8; --status-guiding:#08776C;
  --status-navigating:#0B6FB8; --status-paused:#946100; --status-error:#C8282B; --status-offline:#76808E;
  --status-maintenance:#9C5A25;
  --sev-critical:var(--status-error); --sev-alarm:#B34A08; --sev-warning:var(--status-paused);
  --sev-info:var(--status-navigating); --sev-ok:var(--status-charging);
  --map-free:#FFFFFF; --map-unknown:#E4E8EE; --map-obstacle:#3D4A58; --map-zone-nogo:#C8282B26; --map-route-done:#B6C0CC;
  --chart-1:var(--accent); --chart-2:var(--status-guiding); --chart-3:var(--status-inspecting); --chart-4:#3D4A58;
  --shadow-overlay:0 8px 24px rgba(14,22,32,0.16);
}
:root {
  --font-sans:"Roboto", system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono:"Roboto Mono", ui-monospace, "SFMono-Regular", Menlo, monospace;
  --space-1:4px; --space-2:8px; --space-3:12px; --space-4:16px; --space-5:24px; --space-6:32px; --space-7:48px;
  --radius-sm:4px; --radius-md:6px; --radius-lg:10px; --radius-xl:14px; --radius-pill:999px;
  --control-sm:28px; --control-md:36px; --control-lg:44px;
  --nav-width:232px; --nav-width-collapsed:64px; --topbar-height:56px;
}
```

Token usage:
- Backgrounds step up: `bg-canvas` (app) → `bg-surface` (panels, cards, nav) → `bg-raised` (hover, inputs, nested, secondary buttons) → `bg-overlay` (menus, dialogs, map tooltips, with `shadow-overlay`).
- Text: `text-primary` content and values; `text-secondary` labels and headers; `text-muted` units, timestamps, placeholders only.
- `accent` is the **only interactive colour** (primary buttons, links, selection via `accent-soft`, focus, the active route on a map). It never means a status.
- Borders: `border-subtle` decorative only; `border-control` for anything operable (3:1).
- Cards never cast shadows; only overlays use `shadow-overlay`.
- Spacing on a 4px grid. Cards: `space-4` padding, `radius-lg`. Controls: `radius-md`. Chips: `radius-sm`. Dialogs: `radius-xl`.
- Control heights: `control-md` default; `control-lg` for mission commands and gloved tablet use; `control-sm` for dense tables and toolbars.

### 20.4 Status and severity (fixed)

| Robot status | Token | Lucide icon | Map marker |
| --- | --- | --- | --- |
| Idle | `status-idle` | `circle-pause` | Solid grey |
| Charging | `status-charging` | `battery-charging` | Solid green, on dock |
| Inspecting | `status-inspecting` | `scan-search` | Solid violet, with heading |
| Guiding | `status-guiding` | `footprints` | Solid teal, with heading |
| Navigating | `status-navigating` | `navigation` | Solid blue, with heading |
| Paused | `status-paused` | `pause` | Solid amber |
| Error | `status-error` | `octagon-alert` | Solid red, pulsing ring |
| Offline | `status-offline` | `wifi-off` | Hollow, dashed, last known position |
| Maintenance | `status-maintenance` | `wrench` | Hollow, solid outline |

| Severity | Token | Meaning |
| --- | --- | --- |
| Critical | `sev-critical` | Act now: robot fault or value far past its alarm limit |
| Alarm | `sev-alarm` | Value crossed its alarm threshold |
| Warning | `sev-warning` | Value in the warning band |
| Info | `sev-info` | Notice: analysis finished, upload complete |
| OK | `sev-ok` | Within limits |

Status colour fills only small things: dots, chip tints at 14% (`color-mix(in srgb, var(--c) 14%, transparent)`), map markers, the left edge of an alarm row. Large areas stay neutral. Always icon + word with the colour.

### 20.5 App shell and layout
- **Side navigation**: `nav-width` 232px on `bg-surface`, collapsible to a 64px icon rail with a **burger button** at the top of the nav (`aria-label` "Collapse menu"/"Expand menu", `aria-expanded`). Collapsed: labels hidden (shown as tooltips/`title`), the alarm count becomes a small badge on the icon, group headings become dividers. Remember the choice per user. Items: Fleet, Live map, Missions (→ Routes / route planner; Routes is its own item until F-18 adds Missions), Inspections, Alarms (count of unacknowledged in `sev-alarm`), Reports; Admin group: Robots, Users and roles (plus sensors, integrations by role). Current page: `accent-soft` background, `accent` icon. Tenant/site switcher at the top. Hidden, not disabled, by role.
- **Top bar**: 56px on `bg-surface`: site selector, search ("Search robots, POIs, alarms"), notifications, avatar.
- **Pages** are fluid: page padding `space-6` (32px) on desktop; side menu + content in a wrapping flex row so the nav stacks on narrow screens; wide tables scroll inside their box.
- Icons: **Lucide**, 16px inline / 20px navigation, stroke 1.75, `currentColor`. Status icons are reserved for their states.

### 20.6 Components (`packages/design-system`: shadcn/ui on Base UI, Tailwind utilities on `hf-` theme names)

Reserved status and severity colours appear in TypeScript only in `src/reserved/tones.ts`, one named treatment per guideline line that sanctions it; what every new component needs is in `docs/design-system/CONTRIBUTING.md` (ADR-0038).

| Component | Rules |
| --- | --- |
| **Button** | Verbs in sentence case. Primary (`accent`/`on-accent`, max one per view), Secondary (`bg-raised` + `border-control`), Ghost (toolbars, rows), Danger (`status-error` outline; admin deletes only). Sizes sm/md/lg. Disabled keeps its label and gets a tooltip saying why ("Robot offline") |
| **StopButton** | "Stop Q-07"; `control-lg`; 2px `status-error` border, 14% tint, `text-primary` label; press-and-hold 600 ms or confirm; mandatory hint text (rule 3); placed apart from Pause/Resume at the end of the command bar |
| **StatusChip** | Nine states only (§20.4); 14% tint, `text-primary` label; Offline is hollow (1px `status-offline` outline) and appends time since last message; never used for alarms |
| **SeverityBadge** | Outline badge in `sev-*`, uppercase label style; Critical is filled (`sev-critical` + `on-accent`); always next to the value/title it qualifies |
| **AlarmRow** | 4px left edge in severity colour; title = asset + measurement + value; meta = robot, site, time, state; actions follow the lifecycle (Acknowledge primary while unacknowledged → Assign → Resolve); acknowledged rows at 72% opacity; sorted by severity then time; Critical never grouped |
| **RobotCard** | Media panel (robot-model product image on `bg-raised`, bottom-aligned; StatusChip top-left, model code top-right in data style); name + model + sensor kit; task with progress; telemetry row; at most one alert line ("+2 more"). Offline image greyscale 50%. Selected: 2px `accent` ring. Whole card is one link. Width 260–300px; grid sorts Error/open alarms/Offline first |
| **KpiTile** | Label + `data-xl` value (unit in `text-muted`) + one delta line; bad deltas `sev-alarm`; max four per row; each answers an operator question |
| **DataTable** | Label-style header; 13px body; numbers/IDs/timestamps right-aligned in data style; hover `bg-raised`; selected `accent-soft`; status via StatusChip/SeverityBadge, never coloured text; every map layer has a table twin |
| **Field** | Label above (label style; unit in the label "Alarm level · °C"); input on `bg-raised` with `border-control`; help in `text-muted`; errors replace help text in `status-error` |
| **Tabs** | Active: `text-primary` + 2px `accent` underline; count chip where attention may be needed; max five tabs |
| **Telemetry** | Battery 40×8 pill + % (green > 30%, amber 15–30%, red < 15%); signal four bars (lit `text-secondary`, unlit `border-subtle`); upload backlog "2.4 GB queued" |
| **ThresholdBar** | Value against OK/warning/alarm bands (severity tokens mixed into `bg-raised` at 30/45/55%); value tick `text-primary`; limits printed beneath |
| **PoiProgress** | Diamond per POI (same as map): grey outline pending, half fill captured, filled uploaded, dashed skipped, slash not started or not captured, "?" progress unknown, dot on robot; no status, severity or `accent` colour until analysed results fill it with `sev-*` (F-20); the state's word beside it, the reason sub-line beneath; a row opens inline to list its captures and reasons; value column in data style (F-18b) |
| **CaptureCard** | Media (viewer from descriptor; sensor images keep their own palettes, never theme-tinted) → POI name → headline value → SeverityBadge → time and robot; "Waiting for analysis" state with location |
| **MapMarkers** | See §20.7 |
| **SideNav** | See §20.5 |

### 20.7 Maps
- 2D occupancy view by default (`map-free`, `map-unknown`, `map-obstacle`); 3D point cloud (phase 2) uses `map-obstacle` for points.
- Active route: `accent` (2px) with direction arrows; travelled part `map-route-done`. Waypoints: small hollow circles. POIs: 12px diamonds filled with the latest `sev-*` result, grey outline when pending; in the map editor, each capturing aim step adds a ray from the node labelled "Field of view unknown" (`accent` when selected); the live map draws no aims (F-15b).
- Robots: 20px circle in status colour with heading wedge; selected = 2px `accent` ring; Offline = hollow, dashed, last known pose, "last seen"; Error = extra `status-error` ring.
- Docks: rounded square with `battery-charging` glyph. No-go/keep-out: `map-zone-nogo` fill with dashed `status-error` outline. Speed zones: `status-guiding` 12% tint with dashed outline and the limit label. Temporary closures: `status-paused` tint with dashed outline and "closed until …".
- Route planner: numbered stop circles, via-points as hollow `accent` circles, locked legs highlighted with a lock glyph; selected stop gets an `accent` ring; validation messages listed beside the map.
- Labels on hover and for the selected item only. Every map has a list/table equivalent.

### 20.8 Voice and content
- Plain, short, operational; sentence case everywhere.
- Object first, then state: "Q-07 paused at waypoint 7"; "Pump P-101 bearing 78.4 °C — above alarm (75 °C)". Always the unit and the threshold beside an out-of-range value.
- Site-local 24-hour times plus relative recency: "10:42 · 4 min ago".
- Buttons are verbs; physical actions name the robot ("Stop Q-07").
- No exclamation marks, emoji or humour in alarms.

### 20.9 Accessibility
- Text ≥ 4.5:1 in both themes; icons, control borders and focus rings ≥ 3:1. Focus ring 2px `focus-ring`, 2px offset.
- Status and severity never colour-only. Every map action has a list equivalent.
- Every command keyboard-reachable; real `<button>`/`<a>`/`<label>` elements; `aria-label` on icon-only buttons.
- Touch targets ≥ 44px on tablet views.
- axe runs on every story in both themes (Vitest browser mode, Playwright provider) and on the console's key flows (Playwright Test).

### 20.10 Key screens (reference designs, both themes)
Fleet overview · Robot dashboard (inspection, Q-07) · Live map (2D LiDAR) · Route planner (Route A) · Mission report (Route A) · Meet & Greet live route (H-02) · Super admin sensor catalogue. Sample robots, sites and values in those screens are illustrative.

---

## 21. Testing and quality gates

- **Unit tests** for domain logic (TypeScript and Python); planner tests with fixed maps and expected stop orders/paths.
- **Contract tests**: `buf breaking` on protobuf; OpenAPI diff on REST and Data API; JSON Schema tests for manifests, descriptors and export schemas.
- **Tenancy tests**: every repository/endpoint has a cross-tenant access test that must fail to read or write.
- **Integrity tests**: interrupted uploads resume and verify; robots never delete unverified data; idempotent re-processing of jobs.
- **Robot simulation**: a fake edge agent that connects over mTLS, streams state/pose, receives commands and uploads runs — used in CI end-to-end tests (including offline periods, reconnects and route deviations).
- **E2E + accessibility**: axe runs on every story in both themes (Vitest browser mode, Playwright provider) and on the console's key flows (Playwright Test).
- **Performance budgets** from §19 (console bundle size, status latency, planner time).
- **RustFS pilot suite** before first customer install and for each RustFS update.

---

## 22. Open questions (defaults already assumed)

- Product name and logo (working name "HumanAGI Fleet").
- RustFS pilot results (fallback SeaweedFS).
- Recovery targets (RPO ≤ 15 min, RTO one working day) — confirm with first customers.
- Retention tiers to sell; air-gapped installs from day one?
- Legal basis and face-blurring rules for PPE detection images (also for exports).
- Export delivery (≤ 15 min), Data API p95 (< 500 ms), planner targets and deviation-policy defaults — confirm in the pilot.
- Phase 2 MQTT broker choice (Mosquitto, EMQX or NATS).
- Permission from Unitree before A2/G1 product images ship in the product or marketing.
- RobotModel fields — confirm with the robot specs (team input 4).

## 23. Glossary

**POI** point of interest (asset + inspection pose + one task per capturing slot) · **Mission run** one execution of a route version · **Route version** a published, immutable planned route · **Local revision** a robot-side change for the current run (`r3.L1`) · **Delivery** a signed offer of files (today a compiled legacy mission and a graph file) the robot pulls from `ingest` and answers once (F-18a) · **Map bundle** signed, versioned package of grid, masks, graph and POIs sent to robots · **Keep-out mask / speed mask** rasterised no-go and speed constraints enforced by robot navigation · **Deviation policy** limits for on-robot re-planning · **Temporary closure** time-limited block on an edge or area, applied without a new map version · **Edge agent** robot-side software on the Jetson · **Robot Link** the robot-initiated gRPC stream · **Export profile** a push-export configuration to customer storage · **Integration credential** API key or OAuth client for the Data API · **EGM** Elephant-Goldfish Model, the Claude Code plugin used to design each backlog item: the *Elephant* is the session that knows the context and writes; a *Goldfish* is a reviewer subagent started with no context, so it judges only what is written · **Full / Lite** the two EGM workflows per backlog item (§5.1) · **IDs** `F-nn` backlog item, `M0`–`M10` backlog milestone, `UC-nn` use case and `NFR-nn` non-functional requirement (design document), `D-nn` decision and `ADR-nnnn` its record
