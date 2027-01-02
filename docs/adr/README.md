# Architecture Decision Records — HumanAGI Fleet

This folder records the architectural decisions behind the HumanAGI Fleet platform. Each record explains one decision: the context, the options considered, what was chosen, and the consequences.

The **Architecture Design Document** (`docs/architecture/`) is the single source of truth for the current design. Its decision log (D-01 to D-39) lists what was decided. These records add why, and what was rejected.

## How to use these records

- **One decision per file**, numbered in order (`NNNN-short-title.md`). Numbers are never reused.
- **Don't rewrite an accepted record when a decision changes.** Write a new ADR, set the old one's status to `Superseded by ADR-NNNN`, and update the design document.
- **New decisions** start from [`template.md`](template.md) with status `Proposed`. They become `Accepted` after review.
- **Keep records short.** A record explains a decision; the design document holds the full design.

## Index

| ADR | Decision log | Decision | Phase | Status |
| --- | --- | --- | --- | --- |
| [0001](0001-docker-compose-deployment.md) | D-01 | Docker Compose for every install in phase 1; optional Helm chart later | 1–3 | Accepted |
| [0002](0002-single-host-then-warm-standby.md) | D-02 | One host per install in phase 1; warm standby in phase 2 | 1–2 | Accepted |
| [0003](0003-robot-initiated-connections.md) | D-03 | The robot always opens the connection to the platform | 1 | Accepted |
| [0004](0004-robot-link-grpc-then-mqtt.md) | D-04 | Robot link: gRPC in phase 1, MQTT in phase 2, same protobuf envelope | 1–2 | Accepted |
| [0005](0005-chunked-upload-integrity-chain.md) | D-05 | Upload: gRPC chunked stream with SHA-256 and ACK per chunk and a run checksum | 1 | Accepted |
| [0006](0006-command-semantics-and-stop-request.md) | D-06 | Commands carry ID, expiry, acknowledgement and revision; Stop is a software stop request | 1 | Accepted |
| [0007](0007-console-react-vite.md) | D-07 | Console: React and TypeScript, built with Vite, served by Nginx | 1 | Accepted |
| [0008](0008-backend-fastify-single-api.md) | D-08 | Backend: one Fastify API in TypeScript | 1 | Accepted |
| [0009](0009-postgresql-timescaledb-postgis.md) | D-09 | PostgreSQL 17 with TimescaleDB and PostGIS; row-level security | 1 | Accepted |
| [0010](0010-job-queue-pg-boss.md) | D-10 | Job queue: pg-boss; 3 retries with backoff; dead-letter queue | 1 | Superseded by ADR-0050 |
| [0011](0011-live-events-listen-notify.md) | D-11 | Live events via LISTEN/NOTIFY; MQTT broker takes over in phase 2 | 1–2 | Accepted |
| [0012](0012-object-storage-rustfs.md) | D-12 | Object storage via S3 API; RustFS 1.0 bundled, pinned and pilot-validated; not MinIO | 1 | Accepted (conditional on pilot) |
| [0013](0013-identity-keycloak.md) | D-13 | Identity: Keycloak (OIDC, SSO, MFA), roles from day one | 1 | Accepted |
| [0014](0014-multi-tenancy-row-level-security.md) | D-14 | Multi-tenancy enforced by row-level security | 1 | Accepted |
| [0015](0015-sensor-descriptors.md) | D-15 | New sensors added by descriptor, without platform code changes | 1 | Accepted |
| [0016](0016-inspection-review-in-console-grafana-for-ops.md) | D-16 | Inspection review in the console; Grafana for ops and engineering | 1–3 | Accepted |
| [0017](0017-optional-gpu-worker.md) | D-17 | Heavy vision analysis on an optional GPU worker | 1 | Accepted |
| [0018](0018-licence-tiers-no-robot-limit.md) | D-18 | No fixed robot limit; retention and storage per licence tier | 1 | Accepted |
| [0019](0019-localisation-on-robot.md) | D-19 | Localisation on the robot; LoRaWAN fallback in phase 2 | 1–2 | Accepted |
| [0020](0020-ros2-network-isolation.md) | D-20 | ROS 2 network isolated; edge agent is the only bridge | 1 | Accepted |
| [0021](0021-customer-data-push-export-and-data-api.md) | D-21 | Customer data via push export and a read-only Data API | 1 | Accepted |
| [0022](0022-scoped-revocable-integration-credentials.md) | D-22 | Scoped, expiring, rotatable, revocable integration credentials | 1 | Accepted |
| [0023](0023-map-editor-signed-map-bundles.md) | D-23 | Map editor with versioned, signed bundles enforced on robots | 1 | Accepted |
| [0024](0024-route-planner-and-on-robot-replanning.md) | D-24 | Route planner workspace; platform plans globally, robot re-plans locally within a deviation policy | 1 | Accepted |
| [0025](0025-monorepo-layout-and-tooling.md) | D-25 | Monorepo layout and tooling: pnpm catalog, TypeScript 6.0, Node 24, dbmate forward-only, pinned images, `tools/` checks | 1 | Accepted |
| [0026](0026-keycloak-shared-realm-organizations.md) | D-26 | One shared Keycloak realm; each tenant is a Keycloak Organization | 1 | Accepted |
| [0027](0027-per-install-robot-ca-and-platform-keys.md) | D-27 | Per-install robot CA with long-lived certificates; separate per-install signing and master keys | 1 | Accepted |
| [0028](0028-per-container-egress-allow-list.md) | D-28 | Outbound access by per-container allow-list (`exporter`, `keycloak`); amends ADR-0021's egress statement | 1 | Accepted |
| [0029](0029-robot-protocol-precedence.md) | D-29 | Robot protocol: fixed new Envelope, filled with the existing Edge Comms Agent messages; config path in fields 30–39 | 1 | Superseded by ADR-0041 |
| [0030](0030-tls-on-internal-hops.md) | D-30 | TLS 1.3 on every internal hop with a per-install internal service CA; amends ADR-0027's key table | 1 | Accepted |
| [0031](0031-platform-admin-path.md) | D-31 | Platform admin path: the super admin is limited to the platform; its grant in PostgreSQL; amends ADR-0026 | 1 | Accepted |
| [0032](0032-mfa-step-up-for-admin-roles.md) | D-32 | MFA by API-driven step-up for the super admin and tenant admin; amends ADR-0026 | 1 | Accepted |
| [0033](0033-invitations-temporary-password-and-code.md) | D-33 | Invitations: a link without a secret plus a Keycloak temporary password as the one-time code | 1 | Accepted |
| [0034](0034-tenant-provisioning-keycloak-postgresql.md) | D-34 | Tenant provisioning across Keycloak and PostgreSQL: one idempotent service, a bootstrap command and the F-39 screen | 1 | Accepted |
| [0035](0035-audit-hash-chain.md) | D-35 | Audit hash chain: per-tenant and platform chains, external anchoring, Keycloak events scoped out | 1 | Accepted |
| [0036](0036-keycloak-realm-provisioning-script.md) | D-36 | Keycloak realm configuration applied by an idempotent provisioning script | 1 | Accepted |
| [0037](0037-database-roles-and-tenant-context.md) | D-37 | Database roles and tenant context: owner and tenant role never log in; tenant tables only through one entry point; policies fail closed; amends ADR-0026 | 1 | Accepted |
| [0038](0038-console-components-shadcn-tailwind.md) | D-38 | Console components: shadcn/ui on Base UI, styled with Tailwind on per-role `hf-` token names; reserved colours only in `tones.ts`; Storybook with axe in both themes; refines ADR-0007 | 1 | Accepted |
| [0039](0039-console-session-backend-for-frontend.md) | D-39 | Console session: a backend-for-frontend keeping verified claims only; amends ADR-0026, refines ADR-0037 | 1 | Accepted |
| [0040](0040-console-tenant-provisioning.md) | — | Console tenant provisioning: the broker runs the provisioning service with the narrow `humanagi_provisioner` login; first-admin re-invite only; one tenant per domain; supersedes part of ADR-0034's F-31 amendment, amends ADR-0031, ADR-0033 and ADR-0037 | 1 | Accepted |
| [0041](0041-robot-protocol-v1-and-robot-side-shim.md) | D-29 | Robot protocol v1: clean messages and a robot-side shim; supersedes ADR-0029, amends ADR-0027 | 1 | Accepted |
| [0042](0042-robot-hostname-and-pinned-enrollment.md) | — | A robot hostname on Nginx with a robot CA certificate; enrollment tokens pin the robot CA root; amends ADR-0027 | 1 | Accepted |
| [0043](0043-robot-identity-package.md) | — | `packages/robot-identity`: the shared, server-only robot identity code; amends ADR-0025 | 1 | Accepted |
| [0044](0044-shared-database-package.md) | — | `packages/db`: the shared database entry point, with the tenant role as a parameter; amends ADR-0037 and ADR-0025 | 1 | Accepted |
| [0045](0045-robot-link-database-outage.md) | — | Robot link availability during a database outage: connected robots stay within five limits; an exception to NFR-19 | 1 | Accepted |
| [0046](0046-ready-for-analysis-rows.md) | — | Ready-for-analysis rows instead of analysis jobs until the job queue exists; amends ADR-0010 | 1 | Accepted |
| [0047](0047-legacy-map-import-platform-master.md) | — | Legacy map import; the platform is the master of maps and route graphs | 1 | Accepted |
| [0048](0048-browser-upload-of-map-files.md) | — | Browser upload of map files by a signed PUT; amends the F-12 design §9 | 1 | Accepted |
| [0049](0049-display-grids-and-validation-severity.md) | — | Display grids and validation severity; amends ADR-0023 | 1 | Accepted |
| [0050](0050-job-queue-in-postgresql.md) | D-10 | Job queue in PostgreSQL tables of our own: slots and payloads, enqueue in the caller's transaction, lease tokens, 4 attempts, dead jobs kept, loops instead of schedules; supersedes ADR-0010, amends ADR-0046 | 1 | Accepted |
| [0051](0051-worker-database-access.md) | — | Worker database access and the Python entry point: the worker roles, the `app.job_slots` relaxation of T2, `humanagi_db`, a storage key limited to maps; amends ADR-0037 and ADR-0044 | 1 | Accepted |
| [0052](0052-robot-state-changes.md) | — | Robot state changes: an append-only record of each robot's state changes, kept 90 days with the stored positions; an exception to D-18 and NFR-06; notes on ADR-0037 and ADR-0044 | 1 | Accepted |
| [0053](0053-generated-graph-files-and-handovers.md) | — | Generated graph files, handovers with node-id windows, and robot reviews; two `/v1` behaviour changes as an exception to rule 18; amends ADR-0047 | 1 | Accepted |
| [0054](0054-zones-compiled-into-the-graph.md) | — | Zones compiled into the graph file until bundles; docks as node roles; the ground index; amends ADR-0023 | 1 | Accepted |
| [0055](0055-validation-ratchet.md) | — | The validation ratchet: structural findings block unless the base version has them; amends ADR-0049 | 1 | Accepted |
| [0056](0056-remap-gate.md) | — | The re-map gate: confirm what stays behind; hand over the new Map only after its old zones are acknowledged; amends ADR-0047 | 1 | Accepted |
| [0057](0057-poi-aims.md) | — | POIs at route nodes; aims as ordered joint-angle steps in a fixed frame; confirmed limits block, unconfirmed warn | 1 | Accepted |
| [0058](0058-route-planning-on-the-graph.md) | — | Route planning on the published graph: travel tables, anchors, leg lookups in `api`, plan jobs never retried, plan contract; refines D-24 | 1 | Accepted |
| [0059](0059-route-versions-and-validity.md) | — | Route versions and validity across map versions: computed in `api` on first read by drivability and stored once; publish recomputes legs; operators plan only; tasks move to F-15d; refines D-24 | 1 | Accepted |
| [0060](0060-via-points-and-locked-legs.md) | — | Via-points and locked legs: via-points in the joined node list (no new navigate target, no validity rule); locks as flags on each stop; chains merged into weighted units before solving; one lock rule; refines D-24 | 1 | Accepted |
| [0061](0061-poi-tasks.md) | — | POI tasks: an implicit default task per capturing slot (at most one POI action per sensor type, checked by validation); changed capture settings in the draft, effective values and the descriptor version per published version; the thermal range kept out until F-18; site managers set, analysts correct in F-22; refines D-15 and D-23 | 1 | Accepted |
| [0062](0062-mission-delivery-behind-the-shim.md) | — | Mission delivery behind the shim: a signed offer on the config path, files pulled by hash with `Ingest.Fetch`, bytes in PostgreSQL, `api` compiles and signs, keys only at enrollment, `humanagi-` files written atomically by the shim, runs for route dispatches, "Version on robot"; refines D-24, D-27 and D-29 | 1 | Accepted |
| [0063](0063-poi-progress-derived-from-evidence.md) | — | POI progress derived from evidence: a pure fold on read over captures, manifest skips and how the run ended, never stored; Skipped only from the robot's record (rule 6); Not started, Not captured, Progress unknown and On robot with their reasons; references resolved through the run's own stops; refines D-06 and D-24 | 1 | Accepted |

Proposed records are added to the design document's decision log and CLAUDE.md §17 when they are accepted. Reserved records hold a number for a decision taken in a published RFC; the owning backlog item writes them up.

## Review note

ADR-0001 to ADR-0023 were written on 25 November 2026 and ADR-0024 on 12 December 2026, from the Architecture Design Document and the design discussions behind it. The rejected options in each record reflect the reasoning that shaped the design. Before treating the set as final, the team should check each "Options considered" section and add anything that was weighed but is missing.
