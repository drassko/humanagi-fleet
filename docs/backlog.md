# HumanAGI Fleet — phase 1 build backlog

The order to design and build phase 1, one feature at a time. Each item names the sections of the Architecture Design Document (`docs/architecture/architecture-design.md`) it implements, the EGM mode to use, and acceptance criteria that must pass before it is done.

Each item also has a `Depends on:` line (earlier items it needs), a **Forward** note where it needs an item that comes later in this list, and an `Inputs:` line naming the rows of `docs/inputs/README.md` it needs. A Forward dependency must be resolved — by reordering or by a stated stub — before the item is designed. **Stub** notes say what an item fakes until a later item delivers the real thing; the later item replaces the stub as part of its acceptance criteria.

Item IDs are permanent and are not renumbered when items move, so the build order is the order of this list, not the numeric order (F-05 comes before F-04, F-09 before F-08).

**How each item runs with EGM**
- **Full** = `/egm:egm-brainstorm` → `/egm:egm-draft` → `/egm:egm-review` → `/egm:egm-resolve` → human approval → implement. The approved design is saved in `docs/designs/<item-id>-<slug>.md`.
- **Lite** = `/egm:egm-lite` (EGM plugin 0.2.0 or later) for small, well-specified work (scaffolding, refactors, fixes): critique pause → `checklist` → `goldfish` spec review → human approval → `exec` → `goldfish` diff review. The approved `egm_lite_checklist.md` is saved as `docs/designs/<item-id>-<slug>.md`, and saved again after the diff review if it changed.
- Every design must stay consistent with the architecture document and the ADRs. If it needs to change a decision, it proposes a new ADR in the same PR.
- After each milestone, run `/egm:egm-drift-report` on `docs/designs/` and fix what has drifted.

Status values: `todo`, `designing`, `approved`, `building`, `done`.

---

## M0 — Foundations

### F-00 Repository scaffolding — Lite — todo
Implements: CLAUDE.md §4 (layout, tooling), Deployment (development); D-01.
Depends on: nothing. Inputs: none.

**Precondition:** the folder is a Git repository with default branch `main`, and the starter kit is the first commit. The human does this (README, Getting started, step 1).

**Decisions to confirm with the human before writing code.** Ask; do not choose silently. Record the answers in **ADR-0025 "Monorepo layout and tooling"**, which is a deliverable of this item:
1. Git host and CI system (the pipeline is written for that system only).
2. Container registry, and whether image signing is set up now or later.
3. Exact image references and tags for PostgreSQL 17 + TimescaleDB + PostGIS (one image that contains both extensions, or a custom build), Keycloak, RustFS 1.0.x and Nginx. Pin every tag; no `latest`.
4. Node.js version (CLAUDE.md says 22 LTS, which reaches end of life in April 2027; 24 LTS is the alternative) and the pnpm version, pinned with `packageManager` in `package.json`.
5. Database migration tool, and whether migrations are forward-only.
6. Dev bootstrap scope: whether F-00 also imports a minimal Keycloak dev realm, creates a self-signed Nginx dev certificate and generates RustFS dev credentials, or only brings the containers up healthy.

**Acceptance criteria**
- Monorepo created as in CLAUDE.md §4; pnpm workspaces, uv projects, buf config, ESLint/Prettier and Ruff/mypy configured.
- `deploy/compose/.env.example` lists every variable the dev stack reads, with placeholder values only.
- Compose puts every service on internal-only networks; an `egress` network is attached only to `exporter` and `keycloak` (ADR-0028).
- `docker compose` dev stack starts PostgreSQL (TimescaleDB + PostGIS), RustFS, Keycloak and Nginx; every container reports healthy within 120 s of `pnpm dev` starting, and a script checks this.
- Every TypeScript workspace and every Python project contains one trivial smoke test; `pnpm test` and `uv run pytest` (in each Python project) exit 0. Empty test suites are not allowed to pass silently.
- `pnpm lint` and `pnpm typecheck` exit 0.
- `packages/proto` contains `buf.yaml` and a placeholder `humanagi/robot/v1/placeholder.proto` (one empty message, removed in F-06) so `buf lint` exits 0. `buf breaking` is added to CI in F-06, once `main` contains real protos.
- CI runs install, lint, typecheck, unit tests (TypeScript and Python) and `buf lint` on every PR.
- Structured JSON logging set up in every service (request ID, tenant ID, robot ID where relevant; never secrets); a correlation ID is passed from `api` through job payloads to workers and to `robot-link`.
- ADR-0025 written (status Proposed) and added to `docs/adr/README.md`.
- A documentation drift check runs in CI and fails on any difference between the copies: CLAUDE.md §17 vs the design document's decision log and the accepted ADRs in the ADR index (IDs and titles; Proposed and Reserved records are skipped); CLAUDE.md §19 vs the NFR table; the roles table; Envelope field names and numbers; container names in the service inventory; entity names in the data model table; CLAUDE.md §20.3 vs `docs/design-system/tokens.css`; `tokens.json` values vs `tokens.css`. It reports which table differs and where.

### F-01 Design system package — Full — todo
Implements: CLAUDE.md §20; `docs/design-system/`; screens in `docs/screens/`; D-07.
**The design must decide:** the React component APIs (props that every later screen builds on); the self-hosted font source for Roboto and Roboto Mono and how it is pinned; the pinned Lucide version; the contrast-check tool; what RobotCard shows while robot images await Unitree permission.
Depends on: F-00. Inputs: 10, 11 (not blocking: working name and neutral silhouette until they arrive).
- `packages/design-system` exports `tokens.css` (dark default, light via `data-theme`), Roboto/Roboto Mono self-hosted, and React components: Button, StopButton, StatusChip, SeverityBadge, AlarmRow, RobotCard, KpiTile, DataTable, Field, Tabs, Telemetry, ThresholdBar, PoiProgress, CaptureCard, SideNav (collapsible), MapMarkers.
- A component gallery page renders every component in both themes.
- Automated contrast check: text ≥ 4.5:1, control borders and focus ≥ 3:1, both themes.
- No raw hex values outside `tokens.css` (lint rule).

### F-02 Console shell — Full — todo
Implements: CLAUDE.md §20.5; Tenancy (role-based navigation); D-07, D-13, D-14.
Depends on: F-01. Inputs: none.
**Stub until F-03/F-04:** role-based hiding reads a fixed role fixture (one per role); per-user settings (nav collapse, theme) are kept in browser storage; the site selector lists seed sites. F-04 replaces the fixture with real roles and server-side per-user settings.
- Side navigation with burger collapse (232 ↔ 64 px), remembered per user; top bar with site selector, search box, notifications, avatar.
- Theme switch (dark/light) per user, applied to every page; no mixed-theme screens.
- Routes for Fleet, Live map, Missions/Routes, Inspections, Alarms, Reports, Admin; items hidden by role.
- Lighthouse/Playwright: first load < 3 s on a LAN profile (NFR-01); the design defines the profile (latency, bandwidth, CPU) and the bundle budget, and CI enforces both.

## M1 — Identity, tenancy and audit

### F-03 Tenancy and row-level security — Full — todo
Implements: Tenancy, identity and roles; Data model (Tenant, Site, User, RoleGrant); D-14; ADR-0026 (Tenant stores its Keycloak organization ID; cross-tenant tests use tokens for two organizations).
Depends on: F-00. Inputs: none.
**Stub until F-20:** F-03 provides the tenant-context helper for background jobs and tests it with a dummy job; F-20 must run every job through it.
- Migrations for Tenant, Site, User, RoleGrant with `tenant_id` and RLS policies.
- Every request and background job sets the tenant context; a helper makes forgetting it a test failure.
- Cross-tenant tests: reading or writing another tenant's rows fails for every table.

### F-05 Audit log — Full — todo
Implements: Security controls (Audit); NFR-14. No ADR yet: the design must decide whether the hash chain is per tenant or global, how concurrent writes are ordered, whether append-only is enforced by grants or triggers, and where platform-level (super admin) events go, and record the answers in a new ADR.
Depends on: F-03. Inputs: none.
- Append-only, hash-chained AuditEvent table; verification job detects tampering.
- All state-changing endpoints write an audit entry (actor, action, target, reason).

### F-04 Keycloak login and roles — Full — todo
Implements: Tenancy, identity and roles (roles table); Security controls; D-13; ADR-0026 (shared realm, tenant = Organization; per-request token → tenant → RoleGrant check; tenant switcher).
Depends on: F-03, F-05. Inputs: none.
- OIDC login from the console; MFA required for admin roles; SSO federation configurable (Entra ID, LDAP), working through the ADR-0028 egress rules. LDAP federation is tested in CI against a containerised LDAP server; Entra ID is checked manually and the result recorded in the PR.
- Six roles enforced in the API as in the roles table; site-scoped grants work.
- Console shell (F-02) uses real roles instead of the role fixture, and per-user settings move from browser storage to the server.
- Super admin support access is time-boxed, needs a reason, and appears in the tenant's audit log (F-05).

### F-31 Users, roles and sites admin — Full — todo
Implements: UC-17; Tenancy, identity and roles (roles table); D-13, D-14; ADR-0026.
Depends on: F-03, F-04, F-05. Inputs: none.
- Tenant admins manage sites (name, timezone, address, escalation contacts), invite users, and grant roles per tenant narrowed to sites; site managers manage their own sites only.
- Tenant identity-provider links (Entra ID, LDAP) configured per tenant organization.
- Every change audited; items a role cannot use are hidden.
- No reference screen exists: the design uses design-system components and is reviewed by a person in both themes.

## M2 — Robots connect

### F-06 Protobuf contract and simulated robot — Full — todo
Implements: Robot edge agent and robot link; APIs and contracts; D-03, D-04, D-06; ADR-0029 (check it against inputs 1–3 before design starts; mapping table of existing → body messages in `packages/proto/README.md`; config-path range 30–39 reserved).
Depends on: F-00. Inputs: 1, 2, 3.
**Stub until F-07:** a development CA script issues test client certificates naming tenant and robot; the simulated robot and tests use them. F-07 replaces it with platform-issued certificates and revocation. The development CA is never used outside dev and CI.
- `packages/proto` defines `humanagi.robot.v1` (Envelope incl. field 15 `RouteDeviation`, RobotLink, Ingest), **built from the existing Edge Comms Agent messages** (see `docs/inputs/`).
- `buf breaking` runs in CI.
- A simulated robot (CLI) connects over mTLS, sends Hello, StateSnapshot, Pose and Events, and answers commands; it can simulate offline periods.

### F-07 Robot registration and certificates — Full — todo
Implements: UC-18 (register robots); Security controls (Robot identity); Data model (Robot, RobotModel); D-03, D-18; ADR-0027 (enrollment token + CSR, URI SAN identity, revocation cache ≤ 60 s and stream close, expiry warnings).
Depends on: F-03, F-04, F-05, F-06. Inputs: 4 (not blocking; RobotModel values marked "to confirm" until it arrives).
**Stub until F-28:** no licence limit on robot count is enforced; F-28 adds the check at registration.
- Tenant admins register robots; the platform issues a per-robot client certificate naming tenant and robot; revocation from the console.
- RobotModel catalogue (code, footprint, max speed, step height, energy profile, product image).
- The simulated robot and tests use platform-issued certificates; the F-06 development CA is limited to dev and CI fixtures.

### F-09 Live events and WebSocket — Lite — todo
Implements: System architecture (live events); D-11.
Depends on: F-03, F-04. Inputs: none.
- LISTEN/NOTIFY behind one internal publisher interface; WebSocket subscriptions filtered by tenant and site; the console reloads state on reconnect.
- The publisher interface is the only way services publish or subscribe; tests run the same suite against an in-memory implementation, proving the phase 2 broker can replace LISTEN/NOTIFY without changing callers (rule 19, D-11).

### F-08 robot-link service — Full — todo
Implements: UC-22; Robot edge agent and robot link; NFR-02, NFR-03; D-03, D-06.
Depends on: F-06, F-07, F-09. Inputs: 1.
- Accepts only robots with valid certificates, only messages for that robot.
- Commands carry ID, expiry and revision; expired commands are never delivered; duplicates ignored; ack states recorded.
- Status and pose published as live events; a status change reaches a WebSocket subscriber ≤ 5 s (measured end to end in the console in F-10); a command reaches a LAN robot ≤ 1 s.
- Reconnect storms (50 simulated robots reconnecting at once) handled without errors.
- Telemetry (pose, battery, activity, link type) stored in the `TelemetrySample` hypertable at 1 Hz for trail replay (F-14).

## M3 — Fleet in the console

### F-10 Fleet overview and robot dashboard — Full — todo
Implements: UC-01, UC-02, UC-04, UC-05, UC-06; screens 01 and 02; D-06, D-11, D-16.
Depends on: F-02, F-08, F-09. Inputs: 11 (not blocking; neutral silhouette).
**Stub until F-12/F-18/F-22:** latest captures, mission progress and open alarms show their empty states; the command bar sends only commands robot-link already supports (Stop, Return to dock); Pause, Resume and Skip POI are hidden until F-18. F-12, F-18 and F-22 each fill in their part of this screen as an acceptance criterion.
- Fleet grid of RobotCards sorted by attention; KPI tiles; open alarms panel; upcoming missions.
- Robot dashboard with mission progress, telemetry, latest captures and command bar (Pause, Resume, Skip POI, Return to dock, StopButton with mandatory hint and press-and-hold).
- Recovery from critical error requires "area confirmed safe" and writes an audit entry.
- A person reviews both themes against `docs/screens/01-*` and `02-*` (layout, order, components and tokens; sample robots and values are illustrative) and records the review in the PR.

## M4 — Data from robots

### F-11 Sensor registry — Full — todo
Implements: UC-18 (attach sensor platforms), UC-19 (sensor catalogue, shared with F-28); Sensor and sensor-platform registry; D-15.
Depends on: F-03, F-07. Inputs: 6, 7.
- JSON Schema for descriptors in `packages/sensor-schema`; upload, validate, version.
- Sensor units assigned to tenants (super admin) and attached to robots (tenant admin).
- Descriptors for the launch sensors (from `docs/inputs/`).

### F-12 Upload and integrity chain — Full — todo
Implements: Inspection missions, upload and data integrity; NFR-07; D-05.
Depends on: F-06, F-11. Inputs: 6 (not blocking; upload tests use synthetic payloads).
**Stub until F-15–F-18 and F-20:** F-12 creates minimal `mission_runs` and `pois` tables (IDs, tenant, site, robot, status; RLS) that later items extend additively, never by renaming or dropping columns. It installs pg-boss and writes analysis job rows in the same transaction as the capture; F-20 processes them.
- Run manifest JSON Schema defined in `packages/shared` (run, POI, task, sensor unit, time, pose, file list with size and SHA-256); every manifest entry validated against it.
- `Ingest.Upload` with 1 MB chunks, SHA-256 per chunk and file, run manifest checksum, read-back verification, "verified" ack.
- Interrupted uploads resume from the last acked chunk; the robot (simulated) never deletes unverified data.
- Capture metadata and analysis jobs written in one transaction; `upload_chunks` and `captures` show what remains on a robot.
- Robot dashboard (F-10) shows latest captures.

## M5 — Maps

### F-13 Map upload and processing — Full — todo
Implements: Maps, localization and live position; D-12, D-19.
Depends on: F-03, F-12 (map files arrive through Ingest). Inputs: 5.
- Upload of point cloud, occupancy grid (PNG + YAML) and frame metadata; map versions; tiling job.
- Test with a real map from `docs/inputs/`.

### F-14 Live map — Full — todo
Implements: UC-07; position rates; screen 03; D-11, D-19.
Depends on: F-09, F-13. Inputs: 5.
**Stub until F-15/F-17:** POI, zone and route layers render from seed fixtures in the dev database; F-15 and F-17 switch them to real data.
- 2D occupancy view with robots (status markers, heading), routes, POIs, zones; offline robots at last pose, dashed; 1 Hz trail replay.
- Table equivalents for robots, POIs and alarms.

### F-15 Map editor — Full — todo
Implements: Map editor; UC-15, UC-31, UC-32; NFR-21; D-23.
Depends on: F-05, F-08, F-13. Inputs: 5, 9.
- All layers in the layers table; tools, snapping, undo/redo; POI placement with field-of-view preview.
- Validation (errors block, warnings don't); draft → publish → compare → roll back; audited.
- Signed map bundle compiled and pushed to robots; acknowledgement per robot shown; dispatch blocked on version mismatch. Bundles carry the signing key ID (ADR-0027).
- Temporary closures apply immediately and expire.
- Live map (F-14) POI and zone layers read real map data instead of seed fixtures.

## M6 — Routes and missions

### F-16 Route planning engine — Full — todo
Implements: Route planner (auto route creation); NFR-22; D-24.
Depends on: F-07 (RobotModel), F-13, F-15 (route graph, zones, POIs). Inputs: 4, 5.
- Planning space from route graph or inflated cost grid; OR-Tools stop ordering with time windows, fixed ends, required order, charging stop; A* paths to approach poses; time and energy estimates.
- ≤ 5 s for 100 POIs and ≤ 1 s for a leg re-plan (to confirm), measured on the reference hardware the design names (the minimum self-hosted server specification); a CI benchmark tracks regressions.
- Golden tests with fixed maps and expected results.

### F-17 Route planner workspace — Full — todo
Implements: Route planner (planning a route, validation); UC-33; screen 04; D-23, D-24.
Depends on: F-15, F-16. Inputs: 9.
- Auto-plan, via-points, reorder, lock legs, approach heading, stop/pass-through, corridor width; partial re-plan on edit; undo/redo; version compare.
- Route validation; publish route version; dispatch now or schedule.
- A person reviews both themes against `docs/screens/04-*` and records the review in the PR.
- Live map (F-14) route layer reads real route versions instead of seed fixtures.

### F-18 Mission dispatch and execution — Full — todo
Implements: Inspection missions (mission run states); Route planner (transfer); UC-03, UC-23; D-06, D-23, D-24.
Depends on: F-08, F-12, F-15, F-17. Inputs: 1.
- Signed mission package sent with the map bundle check (signing key ID per ADR-0027); mission run and POI state machines; schedules.
- Simulated robot runs a mission offline and uploads afterwards.
- Robot dashboard (F-10) shows mission progress and enables Pause, Resume and Skip POI.

### F-19 On-robot re-planning and deviations — Full — todo
Implements: Route planner (on-robot re-planning, revisions); UC-34, UC-35; NFR-23; D-24.
Depends on: F-14, F-18. Inputs: 1, 3.
- The deviation policy (wait time, detour limit, approval areas, offline behaviour) and local revisions `rN.Lk` are defined in the contract and applied by the simulated robot; the real edge agent applies them in F-36.
- `RouteDeviation` reported online and queued offline (≤ 1 min after reconnect); stale platform patches rejected with current revision and position.
- Console shows deviations on the live map and mission report; site manager accepts or dismisses closure/map-change proposals.
- Simulation tests: blocked leg online, offline, no path, battery reserve.

## M7 — Analysis, alarms, reports

### F-20 Job processing and CPU worker — Full — todo
Implements: Analysis (job processing); D-10, D-17.
Depends on: F-12. Inputs: 6, 7, 8, 12.
- pg-boss queues per type; lease, idempotent results, 3 retries with backoff, dead-letter view for admins; queue depth and oldest-job age shown per queue.
- Every job runs through the F-03 tenant-context helper; processes the analysis jobs F-12 already writes.
- First analyzers: thermal statistics/hotspot, vibration spectrum, acoustic leak localization (with sample data).
- Optional GPU worker profile wired, with one sample model.

### F-21 External Worker API — Full — todo
Implements: External worker protocol; UC-21; D-08, D-10.
Depends on: F-04, F-20. Inputs: none.
- `job.expected`, `job.ready`, claim with lease, result/failure; expired claims return to the queue.
- Service tokens are scoped to named tenants and analysis types; a worker cannot claim, read inputs for, or post results to jobs outside its scope (cross-tenant test).
- Input links are short-lived signed links (rule 10); result posts are idempotent per job and claim.

### F-22 Thresholds and alarms — Full — todo
Implements: Thresholds; Alarm lifecycle; UC-10, UC-16; D-10, D-16.
Depends on: F-20. Inputs: 8.
- Warning/alarm levels with hysteresis, rate of change, baseline deviation.
- Lifecycle Raised → Acknowledged → Assigned → Resolved → Closed; in-app and email notifications with escalation. Emails are `exporter` jobs sent through the configured SMTP relay (ADR-0028).
- Fleet overview (F-10) shows the open alarms panel from real alarms.
- Alarms list page (filter by site, severity, state; sorted by severity then time) — no reference screen; reviewed by a person in both themes.

### F-23 Mission report and asset history — Full — todo
Implements: Reports; UC-08, UC-09, UC-11; screen 05; D-16.
Depends on: F-18, F-22. Inputs: none.
- Report page with every POI, captures, values and threshold status; PDF from headless Chromium; CSV export; asset history.
- Inspections list page (mission runs with status, robot, route, data status; filters).

## M8 — Customer data integration

### F-24 Integration credentials — Full — todo
Implements: Integration credentials; UC-28; NFR-19; D-22.
Depends on: F-04, F-05. Inputs: none.
- API keys (Argon2id, prefix `hfk_live_`) and OAuth clients (Keycloak, 15-min tokens); scopes, expiry, IP allowlist; rotate with overlap; revoke ≤ 60 s; audit and anomaly alerts.

### F-25 Data API and webhooks — Full — todo
Implements: Pull: Data API; webhooks; UC-30; NFR-20; D-21, D-22.
Depends on: F-18, F-22, F-24. Inputs: none.
- `/data/v1` resources with `updated_since`, cursors, tombstones; bulk exports; rate limits; signed webhooks with event IDs and delivery log; OpenAPI 3.1 published.

### F-26 Push export (exporter) — Full — todo
Implements: Push: export to customer storage; UC-29; NFR-18; D-21.
Depends on: F-20, F-24. Inputs: none.
- Export profiles for S3, Azure, GCS with federated credentials and connection test; Hive layout; manifest last; at-least-once; 24 h retries; delivery log and re-send; privacy options, including face blurring before export and PPE images excluded unless enabled.
- Egress per ADR-0028: allowed hosts derived from export profiles and webhook subscriptions, firewall rules refreshed on change; CI network test proves containers outside the egress table cannot connect out and `exporter`/`keycloak` reach only configured targets.

## M9 — Meet & Greet

### F-27 Directory, guide routes and live patches — Full — todo
Implements: Meet & Greet navigation; UC-12, UC-13, UC-14, UC-24; screen 06; D-04, D-24.
Depends on: F-08, F-15, F-16. Inputs: 9.
- Places and people with aliases; `ResolveRequest` with fuzzy matching and candidates; route planning on the graph; `RoutePatch` revisions acknowledged before following; guest queue.

## M10 — Admin and packaging

### F-28 Super admin: tenants, licenses, sensor catalogue — Full — todo
Implements: UC-19, UC-20; Licensing; screen 07; D-15, D-18.
Depends on: F-04, F-11. Inputs: none.
- Tenant management; signed license file checked offline (robots, sites, modules, retention, storage tier); sensor catalogue screen.

### F-29 The `humanagi` tool, backups and restore — Full — todo
Implements: Deployment; NFR-08, NFR-09, NFR-11; D-01, D-02, D-12.
Depends on: F-03, F-12. Inputs: none.
- `install` (unique credentials incl. RustFS keys; volume ownership UID 10001), `upgrade` (migrations as one-shot container), `backup`, `restore`, `status`, `logs`.
- pgBackRest base backup + WAL archiving; object-store copy; restore on a clean host tested in CI.
- `install` and `upgrade` write and verify the ADR-0028 `DOCKER-USER` firewall rules; `status` shows the effective egress table.
- Key handling per ADR-0027: install generates the three keys and hands the root CA key to the operator; backup exports keys encrypted with an operator passphrase; intermediate and signing key rotation commands; restore tested with and without keys.

### F-30 RustFS pilot test suite — Lite — todo
Implements: Deployment (object storage); Risk R3; D-12.
Depends on: F-00. Inputs: none.
- Automated tests: multipart upload, per-part checksums, versioning, lifecycle, backup, restore, upgrade; runs for every RustFS update.

## E — Edge agent (parallel track)

These items build the real robot-side agent in `edge/` (CLAUDE.md §7). They run in parallel with the platform milestones: an item can start as soon as the items in its `Depends on:` line are done. The edge agent is released separately from the platform: its own version tags, arm64 images for the Jetson, signed like the platform images.

**Hardware precondition.** F-35 to F-38 need a robot (or at least a Jetson with the robot's software stack) for hardware-in-the-loop tests: input 13. Until it is available they are tested against the simulator only, and the item is not `done`.

### F-32 Edge agent import and build — Lite — todo
Implements: Robot edge agent and robot link (edge agent modules); D-20, D-29.
Depends on: F-00. Inputs: 1, 3.
- The existing Edge Comms Agent code becomes the first commit in `edge/agent/`, unchanged, with its origin and version recorded in `edge/agent/README.md`.
- CI builds and unit-tests it, produces a signed arm64 image for the Jetson, and tags edge releases separately from platform releases.
- The agent reports its version on connect (`Hello`).
- No ROS 2/DDS, rosbridge or SDK port is exposed outside the robot (rule 2); a CI check inspects the image and Compose/service files for published ports.

### F-33 Link client and enrollment — Full — todo
Implements: Robot edge agent and robot link; UC-22; D-03, D-04, D-06; ADR-0027, ADR-0029.
Depends on: F-06, F-07, F-08, F-32. Inputs: 1, 3.
- The agent generates its key and CSR on the robot and enrolls with a one-time token; renews with its current certificate before expiry.
- `RobotLink.Connect` stream: `Hello`, full `StateSnapshot` after every reconnect, per-robot `seq`, keepalives, reconnect with backoff, roaming between access points and Wi-Fi ↔ 4G/5G.
- Commands: expired commands never applied, repeated IDs ignored, acks accepted / rejected-with-reason / completed (rule 4).
- If robots in the field run the old agent: the migration path agreed in ADR-0029 is tested end to end.

### F-34 Upload queue — Full — todo
Implements: Inspection missions, upload and data integrity (robot side); NFR-07; D-05.
Depends on: F-12, F-33. Inputs: 6.
- Files and manifest entries on disk; the queue survives restarts and power loss.
- Uploads small items first; resumes from the last acknowledged chunk; deletes local data only after the platform's "verified" acknowledgement (rule 9).
- Reports the upload backlog ("2.4 GB queued") in its state.

### F-35 Robot adapter (Unitree SDK2) — Full — todo
Implements: Robot edge agent and robot link (robot adapter); D-19, D-20, D-23.
Depends on: F-33. Inputs: 3, 4, 13.
- Reads state, battery, pose (map frame and map version), faults; sends navigation goals; the only brand-specific module.
- Loads keep-out and speed masks into the robot's own navigation through SDK2 or ROS 2, and verifies they are enforced on each supported model (ADR-0023 follow-up).
- ROS 2 stays on the robot's internal network; the agent is the only bridge (rule 2).

### F-36 Mission executor and deviation policy — Full — todo
Implements: Route planner (transfer, on-robot re-planning, revisions); UC-34, UC-35; NFR-23; D-24.
Depends on: F-18, F-19, F-35. Inputs: 1, 3, 13.
- Verifies the signed mission package and map bundle (ADR-0027), then runs the route waypoint by waypoint, online or offline.
- Applies the deviation policy on board: small obstacles inside the corridor, blocked leg > 20 s, no path within the limit, battery below reserve; local revisions `rN.Lk`; skips a POI only with a recorded reason (rule 6).
- Never enters a keep-out area or exceeds a speed zone; uploads the as-driven path, deviations and LiDAR snapshots after reconnect (≤ 1 min).

### F-37 Sensor runtime, drivers and on-robot analysis — Full — todo
Implements: Sensor and sensor-platform registry (driver containers); Analysis (on the robot); D-15.
Depends on: F-11, F-34. Inputs: 6, 7, 13.
- One driver container per sensor named in the robot's descriptor; `capture(action, params)` at each POI; manifest entry per capture.
- Drivers for the launch sensors in `edge/drivers/`.
- Analyzers marked edge-capable (for example thermal hotspot detection) run on the robot; their results travel with the upload.

### F-38 Config and update client — Full — todo
Implements: Robot edge agent (config and update client); Map editor (sync to robots); NFR-21; D-23; ADR-0027.
Depends on: F-15, F-33. Inputs: 13.
- Receives, verifies and loads map bundles on the config path (body fields 30–39, ADR-0029) and acknowledges them; reports the loaded map version.
- Pulls descriptors and driver images; reports versions of agent, drivers, descriptors and map.
- Accepts signing-key rotation messages (ADR-0027).

---

## Definition of done (every item)

- Acceptance criteria above pass in CI.
- RLS and cross-tenant tests for new tables; role checks and audit for new endpoints.
- Contracts updated first (OpenAPI, protobuf, JSON Schema) and compatibility checks green.
- UI checked in dark and light themes, keyboard-only, with axe.
- Approved EGM design in `docs/designs/` matches the code (drift report clean). For Lite items this is the approved checklist, re-saved after the diff review if it changed.
- `CLAUDE.md` or an ADR updated if a decision changed.
