# HumanAGI Fleet — Architecture Design Document

| Date | December 2026 |
| --- | --- |
| Version | 2.0 |
| Revision | 1 |

- [Introduction](#introduction)
- [Phases](#phases)
- [Use cases](#use-cases)
- [Non-functional requirements](#non-functional-requirements)
- [System architecture](#system-architecture)
- [Deployment](#deployment)
- [Network and security](#network-and-security)
- [Tenancy, identity and roles](#tenancy-identity-and-roles)
- [Robot edge agent and robot link](#robot-edge-agent-and-robot-link)
- [Sensor and sensor-platform registry](#sensor-and-sensor-platform-registry)
- [Maps, localization and live position](#maps-localization-and-live-position)
- [Map editor](#map-editor)
- [Route planner](#route-planner)
- [Inspection missions, upload and data integrity](#inspection-missions-upload-and-data-integrity)
- [Analysis, thresholds, alarms and reports](#analysis-thresholds-alarms-and-reports)
- [Customer data integration](#customer-data-integration)
  - [Push: export to customer storage](#push-export-to-customer-storage)
  - [Pull: Data API](#pull-data-api)
  - [Integration credentials](#integration-credentials)
- [Meet & Greet navigation](#meet--greet-navigation)
- [Data model and storage layout](#data-model-and-storage-layout)
- [APIs and contracts](#apis-and-contracts)
- [Technology stack](#technology-stack)
- [Risks](#risks)
- [Open questions](#open-questions)
- [Decision log](#decision-log)

## Introduction

This is the reference architecture for the HumanAGI Fleet platform and the single source of truth for its design.

The platform monitors, dispatches and reports on Unitree quadruped inspection robots and humanoid Meet & Greet robots, for many customers, on our cloud or on a customer's own servers, from the same container images. Phase 1 ships both robot roles on Docker Compose. Phase 2 adds MQTT, a warm standby and LoRaWAN. Later phases add an optional Helm chart for Kubernetes, engineering analytics and scale features.

## Phases

The project is divided into three phases. Phase 1 is a complete product for both robot roles; phases 2 and 3 add resilience, new links and analytics without changing the core design.

*Table 1 - Implementation phases*

| Area | Phase 1 (first release) | Phase 2 | Phase 3 |
| --- | --- | --- | --- |
| Robot roles | Inspection and Meet & Greet | — | — |
| Hosting | Our cloud (multi-tenant) and self-hosted; one Docker Compose host per install | Warm standby host (required for our cloud, optional for self-hosted) | Optional Helm chart for Kubernetes, for customers who run a cluster (can move to phase 2 on demand) |
| Backups | Nightly base backup plus continuous WAL archiving; object-store copy | Streaming replication to the standby | — |
| Robot link | gRPC, robot dials out, over Wi-Fi and 4G/5G | MQTT, migrated robot by robot; LoRaWAN position fallback | 5G direct channel for critical alerts |
| Upload | gRPC chunked upload with the full integrity chain | — | Optional direct S3 multipart for very large files |
| Maps | Map editor (walls, no-go and speed zones, POIs, route graph, places), versioned sync to robots, live positions | 3D point-cloud view; POI targets in 3D; geo-referencing | — |
| Analysis | On robot, CPU workers, optional GPU worker, external Worker API | — | Trend and baseline models per asset |
| Alarms and reports | Thresholds, alarm lifecycle, notifications, PDF mission reports | CMMS and Teams/Slack webhooks | Periodic site summaries |
| Meet & Greet | Place and people directory, route graph, live route edits, guest queue | Calendar integration (Microsoft 365, Google) | — |
| Operations | Health checks, logs, `humanagi` install tool | Prometheus and Grafana for system health | Grafana engineering dashboards |
| Customer data | Push export to S3, Azure and Google Cloud storage; read-only Data API; scoped, revocable credentials; webhooks | — | Apache Iceberg tables in the customer's lake |
| Route planning | Route planner workspace; auto route creation; transfer with the map; on-robot re-planning within a deviation policy | POIs split across several robots; travel times learned from past runs; multi-floor routes with lifts | Fleet traffic coordination |

## Use cases

Thirty-five use cases across ten actors; thirty-two are in phase 1.

*Table 2 - Use cases*

| ID | Actor | Use case | Phase |
| --- | --- | --- | --- |
| UC-01 | Operator | See the fleet: every robot's status, battery, connectivity and top alarm | 1 |
| UC-02 | Operator | Open a robot dashboard: mission progress, live map, latest captures, sensors | 1 |
| UC-03 | Operator | Dispatch an inspection mission now or on a schedule | 1 |
| UC-04 | Operator | Pause, resume or skip a POI; send a robot back to its dock | 1 |
| UC-05 | Operator | Send a stop request (clearly labelled as not an E-stop) | 1 |
| UC-06 | Operator | Recover a robot from a critical error: confirm safe, reset, audit entry | 1 |
| UC-07 | Operator | Watch robots live on the site map | 1 |
| UC-08 | Analyst | Review a mission's results POI by POI, with captures and thresholds | 1 |
| UC-09 | Analyst | Compare an asset's values across runs | 1 |
| UC-10 | Analyst / Operator | Acknowledge, assign and resolve alarms | 1 |
| UC-11 | Analyst | Export a mission report as PDF or CSV | 1 |
| UC-12 | Guest (via robot) | Ask for a room or a person and be guided there | 1 |
| UC-13 | Operator | Change a guide route live: skip a waypoint, close a corridor, change the destination | 1 |
| UC-14 | Operator | Manage the guest queue at reception | 1 |
| UC-15 | Site manager | Upload and version maps; edit waypoints, the route graph, POIs, zones and places | 1 |
| UC-16 | Site manager | Set thresholds per POI output | 1 |
| UC-17 | Tenant admin | Manage users, roles, sites and integrations | 1 |
| UC-18 | Tenant admin | Register robots and attach sensor platforms | 1 |
| UC-19 | Super admin | Manage tenants and licenses | 1 |
| UC-20 | Super admin | Add sensor types by descriptor; assign units to tenants | 1 |
| UC-21 | External worker | Receive job notices, claim jobs, post results | 1 |
| UC-22 | Robot | Connect, receive commands, report status and position | 1 |
| UC-23 | Robot | Run a mission offline and upload its data when connected | 1 |
| UC-24 | Robot | Resolve a guest request and follow route revisions | 1 |
| UC-25 | Robot | Report position over LoRaWAN when Wi-Fi and cellular are down | 2 |
| UC-26 | Engineer | Monitor platform health and diagnose remotely | 2 |
| UC-27 | Engineer | Build ad-hoc analysis dashboards | 3 |
| UC-28 | Tenant admin | Create, scope, rotate and revoke integration credentials | 1 |
| UC-29 | Tenant admin | Set up an export profile to the customer's cloud storage; backfill a date range | 1 |
| UC-30 | Customer platform | Pull its robots' data incrementally through the Data API; receive webhooks | 1 |
| UC-31 | Site manager | Edit and publish a map: walls, no-go and speed zones, POIs, route graph, places | 1 |
| UC-32 | Operator | Close a corridor or area temporarily, with an expiry time | 1 |
| UC-33 | Site manager (tenant admin); operators plan only | Plan a route automatically from selected POIs, adjust it and publish it | 1 |
| UC-34 | Robot | Re-plan around a blocked path within the deviation policy, online or offline, and report it | 1 |
| UC-35 | Site manager | Review obstacles reported by robots; accept them as a temporary closure or a map change | 1 |

## Non-functional requirements

Targets marked "to confirm" are working values to be checked in the pilot.

*Table 3 - Non-functional requirements*

| ID | Requirement | Target | How the design meets it |
| --- | --- | --- | --- |
| NFR-01 | Console first load | < 3 s on site LAN | Static files from Nginx, code-split bundles |
| NFR-02 | Robot status on screen | ≤ 5 s after the robot reports it | Robot Link → live events → WebSocket |
| NFR-03 | Command reaches the robot | ≤ 1 s on site LAN when connected | Open robot stream; no polling |
| NFR-04 | Patrol data analyzed | ≤ 15 min after upload completes | Parallel workers; GPU worker for heavy models |
| NFR-05 | Robots per site | No fixed limit; capacity sized per install | Stateless services, workers added as needed |
| NFR-06 | Retention and storage | Per license tier; default 12 months and 10 TB; telemetry samples, robot state changes and robot events 90 days (ADR-0052) | Timescale compression and retention policies; object lifecycle rules |
| NFR-07 | No silent data loss | Every capture accounted for | Integrity chain; robot deletes local data only after server verification |
| NFR-08 | Recovery point (phase 1) | ≤ 15 min of database changes (to confirm) | Continuous WAL archiving to object storage |
| NFR-09 | Recovery time (phase 1) | Restore on a new host within one working day (to confirm) | `humanagi restore` from backups |
| NFR-10 | Availability (phase 2, our cloud) | 99.5% monthly | Warm standby with streaming replication |
| NFR-11 | Service restart | < 60 s | Container health checks and restart policies |
| NFR-12 | Transport security | TLS 1.3 everywhere; mutual TLS for robots | Certificates issued at provisioning |
| NFR-13 | Authenticated, authorized actions | Every request checked for user, role, tenant | Sessions created from verified Keycloak tokens, API checks, row-level security |
| NFR-14 | Tamper-evident audit log | 12 months minimum | Append-only table with a hash chain |
| NFR-15 | Contract versioning | No breaking change without a new major version | Semver on protobuf packages and REST API |
| NFR-16 | Robot control isolation | ROS 2 unreachable from any network | Dual-interface robot; edge agent as sole bridge |
| NFR-17 | Crash-safe processing | Jobs survive restarts | Jobs in PostgreSQL (ADR-0050), idempotent workers, retries, dead jobs kept |
| NFR-18 | Export delivery to customer storage | ≤ 15 min after a run is analyzed (to confirm) | Export jobs queued at analysis completion; parallel uploads; retries for 24 h |
| NFR-19 | Credential revocation | Effective everywhere ≤ 60 s | One current certificate per robot, reloaded by `robot-link` and `ingest` at least every 30 s (F-07, ADR-0027 amendment); during a database outage, connected robots stay connected within the limits of ADR-0045; OAuth tokens revoked in Keycloak |
| NFR-20 | Data API responsiveness | p95 < 500 ms per page (to confirm) | Cursor paging on indexed columns; continuous aggregates; rate limits per credential |
| NFR-21 | Map change reaches robots | ≤ 1 min after publishing, for online robots | Bundle pushed over the Robot Link config channel; robot acknowledgement shown in the console |
| NFR-22 | Auto route planning | ≤ 5 s for a route of 100 POIs; ≤ 1 s to re-plan an edited leg (to confirm), on the minimum self-hosted server, end to end at the 95th percentile | Plans on plan-only worker slots; travel tables stored per map version, so a leg is looked up in `api` (F-16, ADR-0058) |
| NFR-23 | Safe behavior without connection | The robot never enters a keep-out area; deviations reported ≤ 1 min after reconnect | Masks and deviation policy enforced on the robot; deviations queued for upload |

## System architecture

Phase 1 runs as about eleven containers on one host. People and outside systems reach the platform only through Nginx and the Fastify API. Robots reach it only through two gRPC services: Robot Link for commands and status, and Ingest for data upload. Everything else talks through PostgreSQL (data, jobs, live events) and object storage (files). Data leaves for customer clouds only through the exporter and the Data API.

![Figure 1 - Architecture map](humanagi-fleet-architecture.png)

*Figure 1 - Architecture map* (editable source: `humanagi-fleet-architecture.drawio`)

The two highlighted services are the only ones robots talk to. In phase 2, an MQTT broker joins `robot-link` as a second robot entry point, and the rest of the picture stays the same.

*Table 4 - Service inventory (phase 1)*

| Container | Built with | Responsibility |
| --- | --- | --- |
| `nginx` | Nginx | TLS for browsers; serves the console's static files; proxies REST and WebSocket to `api` |
| `api` | Fastify, TypeScript | REST API, WebSocket live updates, login checks, roles and tenant scope, audit log, Worker API, Data API (`/data/v1`), short-lived file links. Holds the domain modules: fleet, missions, maps, routes, sensors, alarms, reports, Meet & Greet, tenants, integrations |
| `robot-link` | Node.js gRPC server | Holds one stream per connected robot; delivers commands with expiry and acknowledgement; receives status, position and events; publishes live events. The only component that talks to robots |
| `ingest` | Node.js gRPC server | Receives chunked uploads, verifies checksums, writes files to object storage and metadata to PostgreSQL, records ready-for-analysis rows |
| `worker` | Python | Platform analysis on CPU: vibration spectrum, thermal hotspots, acoustic leaks; runs reports, map processing (import checks, display grids) and route planning jobs |
| `worker-gpu` (optional) | Python, CUDA | Heavy vision models such as PPE detection, on a machine with an NVIDIA GPU |
| `postgres` | PostgreSQL 17, TimescaleDB, PostGIS | All structured data, time series, map geometry, job queue (our own tables, ADR-0050), live events (LISTEN/NOTIFY) |
| `objectstore` | RustFS 1.0 (S3 API), single-node mode | Raw captures, processed outputs, map point clouds, graph files and grid images, reports, backups. Customers may use their own S3 instead |
| `keycloak` | Keycloak | Login, SSO with Entra ID or LDAP, MFA (required for admins), roles, OAuth client credentials for integrations; outbound access to configured identity providers and SMTP relay only (ADR-0028) |
| `provision-broker` | Node.js, TypeScript (api image) | Holds the Keycloak provisioning secret and the provisioning database login (`humanagi_provisioner`, limited to the provisioning functions); serves invitation and tenant verbs to `api` only, over mutual TLS 1.3; no published port; on its own network with `api`, `keycloak` and `postgres` (F-31, F-39, ADR-0034, ADR-0040) |
| `backup` | pgBackRest | Nightly base backups, continuous WAL archiving, object-store copies |
| `exporter` | Python | Pushes exports to customer cloud storage, sends webhooks and application emails; outbound access to its configured targets only (ADR-0028) |

Phase 2 adds `mqtt` (broker), a standby host, and `prometheus`, `grafana` and `loki` (`monitoring` profile).

## Deployment

Every install is one `docker-compose.yml` plus an `.env` file, running the same signed images. Phase 1 uses Docker Compose only: most customers do not run Kubernetes, and Compose needs no specialist skills to operate. An optional Helm chart for Kubernetes follows in phase 2 or 3, built from the same images.

*Table 5 - Deployment*

| Mode | Operated by | Tenancy | Phase 1 | Phase 2 |
| --- | --- | --- | --- | --- |
| HumanAGI Cloud (shared) | Us | Many tenants, isolated by row-level security | One Compose host on a cloud VM | Warm standby host in a second availability zone |
| Dedicated cloud | Us, one stack per customer | Single tenant, many sites | One Compose host | Warm standby as an option |
| Self-hosted | Customer IT, on their servers | Single tenant, many sites | One Linux server, plus a GPU machine if needed | Warm standby as an option |

**The `humanagi` tool.** Field engineers and customer IT never edit Compose files. The tool covers `install`, `upgrade`, `backup`, `restore`, `status` and `logs`. An upgrade pulls new images, runs database migrations as a one-shot container, then restarts services.

**Compose profiles** switch optional parts on: `gpu` adds `worker-gpu` (on the same host or a separate GPU machine), and `monitoring` adds Prometheus and Grafana in phase 2.

**Minimum self-hosted server.** 4 vCPU x86_64 (2020 or later), 16 GB RAM and 200 GB SSD, running the whole phase 1 stack. It is also the reference hardware for NFR-22 (F-16).

**Self-healing on one host.** Every container has a health check and `restart: unless-stopped`; systemd starts the stack at boot.

**Backups (phase 1).** pgBackRest takes a nightly base backup and archives WAL continuously, so at most a few minutes of database changes are at risk. Object storage is copied nightly to a second location: another disk, a NAS or a cloud bucket, as the customer chooses. `humanagi restore` rebuilds an install on a new host, and the restore is tested at every release.

**Warm standby (phase 2).** A second Compose host runs PostgreSQL as a streaming replica, and object storage replicates to it. Failover is a single `humanagi promote` command. It is not automatic in phase 2, which avoids split-brain on two-node setups. Robots reconnect to the new host through a DNS name or floating IP, and while the platform is down they buffer their data.

**Scaling within Compose.** First a bigger host. Then PostgreSQL and object storage move to their own host or a managed service, and workers run on more machines with a worker-only profile. Workers pull jobs from the database, so no orchestrator is needed.

**Kubernetes (optional, phase 2 or 3).** For customers who already run a cluster, a Helm chart deploys the same images with the same configuration. The `.env` settings map one-to-one to Helm values, and the database-migration step becomes a pre-upgrade job. PostgreSQL and object storage should run outside the cluster, as managed services or the customer's existing ones, so the chart stays stateless. The cluster then reschedules services after a node failure, while the customer's own Kubernetes team operates it. Compose remains the default and the tested path for every release.

**Object storage: RustFS.** The bundled object store is RustFS, an S3-compatible store written in Rust and licensed under Apache 2.0. It reached its 1.0 general-availability release on 16 September 2026, which declared the core storage engine production-ready. It runs as a single container, which suits one-host Compose installs, and covers what the platform needs: multipart upload, versioning, lifecycle rules and erasure coding. Because the project is young, the design limits the risk:

- Only S3 API calls are used.
- Installs pin a 1.0.x release, and preview features are never enabled.
- `humanagi install` generates unique credentials, replacing the default admin keys, and prepares the data volume for the container's fixed user (UID 10001).
- A pilot test suite covers multipart upload, per-part checksums, versioning, lifecycle, backup, restore and upgrade, and runs again for every RustFS update.

**Licensing and updates.** A signed license file sets robots, sites, modules, retention and storage tier, and is checked offline. Online installs pull images from our registry; air-gapped installs import an offline bundle.

**Development** uses the same images, with a Compose override for hot reload (Vite dev server, `tsx watch` for TypeScript services).

## Network and security

Every connection is opened from the less trusted side towards the platform, and robots never accept incoming connections. This keeps firewall rules short and works the same on a factory LAN, over 4G/5G and to our cloud.

*Table 6 - Zones*

| Zone | Contents | Trust | Reachable from |
| --- | --- | --- | --- |
| 1 · Robot internal | ROS 2/DDS, sensors, navigation, Unitree firmware | Highest | Nothing outside the robot |
| 2 · Robot edge | Edge agent on the Jetson (the only bridge to zone 1) | High | Nothing; it only dials out |
| 3 · Platform services | `api`, `robot-link`, `ingest`, workers | High | Zone 2 (robot ports), zone 5 (through Nginx) |
| 4 · Data | PostgreSQL, object storage, backups | High | Zone 3 only |
| 5 · Users | Browsers, external workers, customer systems | Medium | — |

*Table 7 - Firewall rules*

| From | To | Allowed | Everything else |
| --- | --- | --- | --- |
| Robot edge agent | `robot-link`, `ingest` | gRPC over mutual TLS on two fixed ports; `robot-link` on 8443 of the robot hostname, published on its own network `robot-edge` (ADR-0042, F-08 amendment) | Blocked |
| Browsers, workers, integrations | `nginx` | HTTPS 443 | Blocked |
| Platform services | PostgreSQL, object storage | Internal Docker network only | Blocked; data ports never published |
| Workers | Internet | None by default (optional model downloads through a proxy) | Blocked |
| Platform | Robots | **Nothing**: no inbound path to robots exists | — |
| `exporter` | Customer storage endpoints, webhook URLs, cloud sign-in endpoints; SMTP relay | Outbound HTTPS 443 to configured hosts; SMTP 587 to the configured relay | Blocked |
| `keycloak` | Tenants' identity providers; SMTP relay | HTTPS 443 and LDAPS 636 to configured hosts; SMTP 587 to the configured relay | Blocked |
| `api`, `robot-link`, `ingest`, data services, `nginx` | Anything outside the platform | **Nothing**: internal-only Docker networks; the published networks (`edge` for `nginx`, `robot-edge` for `robot-link`) have IP masquerade off | — |
| `provision-broker` | `keycloak` and `postgres` only (its own internal network, shared with `api`, `keycloak` and `postgres`) | HTTPS to Keycloak's admin API; PostgreSQL as `humanagi_provisioner`; it answers only `api`'s client certificate (F-39, ADR-0040) | Blocked |

*Table 8 - Security controls*

| Control | Implementation | Phase |
| --- | --- | --- |
| Transport encryption | TLS 1.3 on HTTPS and gRPC, and on every internal hop between containers with certificates from a per-install internal service CA (D-30) | 1 |
| Robot identity | Per-robot client certificate issued at provisioning; revocable from the console | 1 |
| User identity | Keycloak OIDC through the API (backend-for-frontend, D-39); SSO with Entra ID or LDAP; MFA by step-up for the super admin and tenant admins (D-32) | 1 |
| Authorization | Role checks in the API plus PostgreSQL row-level security | 1 |
| Audit | Every command, configuration change, credential change made through the platform, and support access, in an append-only, hash-chained table. Credential changes made inside Keycloak (logins, password and authenticator changes) are recorded by Keycloak's event store, kept at least 12 months | 1 |
| Data integrity | SHA-256 per chunk and per run; schema validation on ingest | 1 |
| Encryption at rest | Encrypted volumes for PostgreSQL and object storage; encrypted backups | 1 |
| Privacy | Optional face blurring before images are viewed; no face or voice storage in Meet & Greet | 1 |
| Supply chain | Signed images, SBOM per release, dependency scanning in CI | 1 |
| Intrusion signals | Alerts on failed logins, unusual commands and certificate misuse | 2 |
| Integration credentials | API keys stored as Argon2id hashes; 15-minute OAuth tokens; scopes, expiry, IP allowlist, rotation; revocation within 60 s; anomaly alerts | 1 |
| Customer destination secrets | Federated identities preferred; any stored secret encrypted with envelope encryption, never displayed again | 1 |
| Webhook authenticity | HMAC-SHA256 signature over timestamp and body; event IDs for deduplication | 1 |

## Tenancy, identity and roles

Every record belongs to a tenant, and each user sees only the robots of the sites they are granted. The hierarchy is:

**Platform → Tenant (customer) → Site (plant, building) → Robots, maps, routes, missions, places**.

**Isolation**

- Database: `tenant_id` on every tenant-owned table, enforced by PostgreSQL row-level security from the session's tenant claim.
- Object storage: one prefix per tenant (`t/<tenant>/…`), optionally one bucket per tenant; browsers and robots get only short-lived signed links.
- Robot link: a robot's certificate names its tenant and robot ID, and Robot Link accepts messages only for that robot.
- Live events: WebSocket subscriptions are filtered by tenant and site on the server.
- The super admin acts on the platform only: tenants, licences, the sensor catalogue, creating a tenant and inviting its admins. Inside a tenant it has only support access (D-31). Its grant lives in PostgreSQL, not in Keycloak, and a platform session never carries tenant authority.
- Support access by a super admin is time-boxed, needs a reason, and appears in the tenant's own audit log (F-40).

**Roles** are granted per tenant and can be narrowed to sites. One person can hold different roles in different tenants, which suits integrators.

*Table 9 - Roles*

| Capability | Super admin | Tenant admin | Site manager | Operator | Analyst | Viewer |
| --- | --- | --- | --- | --- | --- | --- |
| Tenants, licenses, sensor catalogue | Yes | – | – | – | – | – |
| Assign sensor kits to tenants | Yes | – | – | – | – | – |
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

Two non-human identities complete the model: **Robot** (client certificate, scoped to one robot) and **Analysis worker** (service account, scoped to named tenants and analysis types).

## Robot edge agent and robot link

The edge agent lets a robot finish a whole mission with no connection, then deliver everything when it reconnects. It runs on the robot's Jetson (Ubuntu, ROS 2) and builds on the existing gRPC Edge Comms Agent.

*Table 10 - Edge agent modules*

| Module | Job |
| --- | --- |
| Robot adapter | Talks to the robot through Unitree SDK2 or ROS 2: state, battery, pose, faults, navigation goals. The only brand-specific module |
| Mission executor | Holds the current mission or guide route locally and runs it waypoint by waypoint, so a dropped link does not stop it; re-plans a blocked leg on board within the route's deviation policy |
| Sensor runtime | Starts one driver container per sensor named in the platform's descriptor; calls `capture(action, params)` at each POI |
| On-robot analysis | Runs analyzers marked edge-capable (for example a PPE model) |
| Upload queue | Files plus a manifest on disk; survives restarts; deletes data only after the platform confirms it |
| Link client | Keeps the connection to Robot Link open, with keepalives and reconnects with backoff, tuned for roaming between access points and moving between Wi-Fi and 4G/5G |
| Config and update client | Pulls descriptors, maps and driver images; reports versions |

**Robot link, phase 1 (gRPC).** The robot opens one long-lived bidirectional stream, `RobotLink.Connect`, to the platform, and every message in both directions travels in one envelope. This turns the existing Edge Comms Agent from a gRPC server into a gRPC client; today's agent is bridged by a robot-side shim (F-41), and the v1 messages are defined in F-06 (ADR-0041).

```protobuf
message Envelope {
  string message_id = 1;      // UUID, used for acks and deduplication; may be empty on Pose
  string robot_id = 2;
  string tenant_id = 3;
  uint64 seq = 4;              // per direction, per connection; a connection runs from one Hello to the next
  google.protobuf.Timestamp sent_at = 5;
  string schema = 6;           // e.g. "humanagi.robot.v1"
  oneof body {
    Hello hello = 10;          // robot → platform, first message after connect
    StateSnapshot state = 11;  // full state after every reconnect
    Pose pose = 12;
    Event event = 13;          // POI reached, capture done, arrived…
    ResolveRequest resolve = 14; // robot → platform: a guest's destination query
    RouteDeviation deviation = 15; // robot → platform: local re-plan or blocked path
    MissionInventory inventory = 16; // robot → platform: mission files by name and hash
    ClockProbe clock_probe = 17; // robot → platform: clock round-trip probe
    MapRegistry map_registry = 18; // robot → platform: where its point clouds are (F-18a)
    Command command = 20;      // platform → robot
    CommandAck ack = 21;       // robot → platform: accepted, rejected, completed
    RoutePatch route_patch = 22;
    Route route = 23;            // platform → robot: full mission or guide route with revision
    ResolveResult resolved = 24; // platform → robot: destination or candidates
    ClockSample clock_sample = 25; // platform → robot: answer to a clock probe
    DeliveryOffer delivery_offer = 30; // platform → robot: signed offer of files to pull (F-18a)
    DeliveryAck delivery_ack = 31; // robot → platform: written or rejected (F-18a)
    // 32–39: config path, reserved by convention
  }
}
```

**Command rules.** Every command carries an ID, an expiry time and the mission or route revision it applies to. The robot accepts it, rejects it with a reason, or reports it completed. A command that has expired is never applied late, and a repeated command ID is ignored.

**Deliveries (F-18a, ADR-0062).** The config path carries the offer; the bytes are pulled from `ingest`. A signed `DeliveryOffer` names the files by hash; the robot fetches them with `Ingest.Fetch` on its certificate and answers with a `DeliveryAck` (written, or rejected with a reason), once per delivery. `Hello` announces the feature and the signing key IDs the robot holds, and the robot reports a `MapRegistry` (where its point clouds are) after its inventory.

**Progress (F-18b).** `StateSnapshot.progress` counts waypoints; a robot that counts mission steps instead (today's agent behind the shim) sends the optional `completed_steps` / `total_steps` and leaves the waypoint fields at 0. `robot-link` stores the counts with their unit, and the console says "Step n of m" or "Waypoint n of m".

**Reliability lives at application level, not in the transport.** Telemetry carries sequence numbers, the robot sends a full state snapshot after every reconnect, and unacknowledged commands are re-offered only until they expire. That is why swapping gRPC for MQTT in phase 2 changes no behaviour.

**Robot link, phase 2 (MQTT).** The edge agent gets an MQTT adapter beside gRPC, and a per-robot setting chooses the transport. Robots migrate one at a time, and rollback means flipping the setting back. Only `robot-link` and the edge link client change.

**Safety boundary.** The platform's Stop is a software stop request. It is not safety-rated: obstacle stopping and the emergency stop stay with the Unitree firmware and the hardware E-stop, and the console says so next to the button. Resetting a robot after a critical error requires an operator to confirm the area is safe, and is audited.

**Robot status.** Activity and connectivity are separate fields: connectivity is `online` or `offline` with a last-seen time.

*Table 11 - Robot status*

| Status | Meaning |
| --- | --- |
| Idle | Ready, no mission |
| Charging | On dock, battery below the ready level |
| Inspecting | Running an inspection mission |
| Guiding | Leading a guest |
| Navigating | Moving without a task (returning, repositioning) |
| Paused | Mission paused by an operator or by the robot |
| Error | Fault reported; needs attention |
| Maintenance | Taken out of service by an admin |

When a robot is offline, the console shows **Offline** with its last-seen time in place of the activity, which is the design system's ninth status chip.

## Sensor and sensor-platform registry

New sensors are added by loading a descriptor (a host command until F-28), not by changing platform code. The descriptor tells the edge agent, the route editor, the analysis pipeline and the console what the sensor captures, what it produces and how to show it.

1. **Sensor type** (catalogue entry, once per model): capture actions and parameters, outputs with data kind and unit, the edge driver image, applicable analyzers, and the viewer for each output.
2. **Sensor platform type**: a set of sensor types plus a control unit (for example a Jetson Orin), with each sensor's mount pose relative to the robot base or to a pan-tilt actuator.
3. **Physical unit**: a sensor unit (serial or asset tag, calibration metadata), grouped with others into a sensor kit. The super admin assigns kits to tenants, and the tenant admin attaches a kit to a robot.

The flow: the descriptor is loaded and validated against a JSON Schema → it joins the catalogue → sensor units are registered into kits → kits are assigned to a customer → the tenant attaches a kit to a robot → the route editor offers the sensor's capture actions at each POI → results show in the viewer the descriptor names.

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

**Limits of "no code change".** A sensor whose outputs use an existing data kind needs only a descriptor and an edge driver container. The existing kinds are image, thermal image, audio, spectrum, acoustic map, scalar, time series, point cloud, detections, and file (download only, F-11). The driver is code, but it lives outside the platform and follows a small contract. A completely new data kind needs one new viewer in the console and, if it is analyzed on the platform, a new analyzer.

## Maps, localization and live position

The robot works out where it is; the platform stores the maps, lets people annotate them, and draws every robot on them live. Localization is solved on the robot: SLAM on its LiDAR map indoors, GPS outdoors, or both together.

**Maps.** Today's robots make their maps on the robot: a 3D point cloud (binary PCD) and a pose graph, in the robot's own map frame. A person imports both in the console; a worker verifies the cloud and derives a 2D **display grid**, which nothing plans on and grid-based checks only warn about (ADR-0047, ADR-0049; F-13). Each site has maps: one Map is one coordinate frame. The map editor publishes its versions; a robot's changed graph on the same cloud comes back as a robot review applied to the draft (ADR-0053); a re-map creates a new Map that replaces the old one, behind a gate that lists the zones, docks and notes left behind (ADR-0056), and carrying annotations over by point-cloud registration is a later item. Version numbers count per site across all its Maps and only grow. The console warns when a robot is localized on a different version than its route.

**Annotations** are stored as PostGIS geometry in the map frame: waypoints and the route graph, POIs with their inspection pose, zones (no-go, slow, ATEX), docks, and Meet & Greet places.

**Position messages** carry either map-frame coordinates (x, y, heading, map version, confidence) or geographic ones (latitude, longitude, heading, accuracy). A geo-referenced map lets both appear on the same view.

*Table 12 - Position update frequency*

| Link | Rate | Phase |
| --- | --- | --- |
| Wi-Fi, 5G | 2–5 positions per second | 1 |
| 4G | 1 per second by default, configurable per tenant to limit mobile data | 1 |
| LoRaWAN fallback | One compact position (about 14 bytes) every few seconds to every few minutes, set by the spreading factor and the EU868 band's 1% duty cycle | 2 |

LoRaWAN messages travel from the robot's LoRa module to a gateway and a network server (such as ChirpStack), which hands them to the platform over MQTT. The platform treats them like any other position message.

**Display.** The 2D occupancy view is the default (phase 1): fast and readable on a control-room screen. A 3D point-cloud view follows in phase 2. A robot that goes silent stays at its last position, greyed and dashed, with its last-seen time. A 1-per-second trail is stored for replay.

## Map editor

Site managers edit maps directly in the console. They draw virtual walls, no-go and speed zones, place POIs, waypoints and the route graph, and mark Meet & Greet places. Edits are drafted, validated and published as a new map version, which every robot on the site receives and enforces in its own navigation stack. Mission routes are planned in the route planner, on the same map canvas.

*Table 13 - Map editor layers*

| Layer | Geometry | Edited by | Robot effect |
| --- | --- | --- | --- |
| Base map | Point cloud from the robot and a derived display grid | Site manager, with a clean-up brush (mark cells free or occupied, erase noise); creates a derived base version | Used for localization and planning |
| Virtual walls | Polylines | Site manager | Enforced: part of the keep-out mask |
| No-go zones (including ATEX and restricted areas) | Polygons, optionally active on a schedule | Site manager | Enforced: part of the keep-out mask |
| Speed zones | Polygons with a maximum speed | Site manager | Enforced: speed mask |
| Waypoints and route graph | Points and edges (direction, cost, stop or pass-through) | Site manager | Followed when navigating |
| POIs | A route node (its position and stop heading) with an asset name and an aim: ordered steps of body pitch, gimbal pan and tilt, and the sensor slots that capture (ADR-0057); capture settings per capturing slot (F-15d, ADR-0061) | Site managers and tenant admins; analysts set thresholds and radiometric corrections (F-22), outside map versions | Robot stops at the node and captures |
| Docks and home positions | Point with orientation | Site manager | Used for charging and returning |
| Meet & Greet places | Point or area, with aliases | Site manager | Destinations for guiding |
| Temporary closures | An edge or area with an expiry time | Operator | Enforced immediately, without a new version |
| Notes | Text labels | Anyone with edit rights | None |

**Editing tools.** Select, move, rotate and vertex editing; draw points, polylines, polygons, rectangles and circles; snap to the grid, to walls in the occupancy map and to existing vertices. The editor also offers distance and area measurement, copy and paste, multi-select, per-layer visibility and lock, undo and redo, keyboard shortcuts, a properties panel and search by name. The editor is built on deck.gl editable layers, in map-frame meters, over the occupancy grid.

**Placing a POI (F-15b).** Today's robots stop only at route nodes, so a POI stands at one route node, with the node's position and stop heading; one POI per node, and a stable POI id across versions and robot reviews. Its aim is an ordered list of steps, each an optional body pitch, an optional gimbal pan and tilt, and the sensor slots that capture there, in angles relative to the node's heading (ADR-0057). The editor checks every step against the sensor platform type's descriptor and the robot model's body pitch range: confirmed limits block publishing, unconfirmed ones warn. Each capturing step shows as a ray from the node, labelled "Field of view unknown", until descriptors carry a sourced field of view. Verified captures are linked to POIs by a worker sweep from the robot's `poi_ref`, by a fixed grammar, and the reason is recorded when no POI matches.

**Validation** runs before every publish. Errors block publishing:

- route edges that cross virtual walls, no-go zones or occupied cells;
- waypoints, POIs or docks inside occupied or no-go space;
- POIs that cannot be reached, or route-graph islands;
- self-intersecting zones, and places without a waypoint;
- POIs with repeated names, aim steps that capture with a slot the sensor platform type lacks or turn a gimbal it doesn't have, and gimbal angles outside confirmed limits (F-15b).

Structural findings (route-graph islands, a missing node 0, repeated node names) block unless the draft's base version already has them and the person acknowledges each one: the validation ratchet (ADR-0055). Warnings do not block: passages narrower than a robot model's footprint, POIs close to a zone edge, every grid-based check while grids are `display` (ADR-0049), and, for POIs, angles outside unconfirmed limits, unconfirmed gimbal mounts, a POI without an aim, and a POI whose node moved or turned since the base version (F-15b).

**Versions and workflow**

1. **Draft.** Private to the editor and autosaved. One editor works on a map at a time, and others see who is editing; an admin can take over.
2. **Validate.** The checks above run, and errors are listed on the map.
3. **Publish.** Creates a new map version with a change note. Annotation edits keep the base map; clean-up edits create a new base version.
4. **Compare and roll back.** A diff view highlights added, changed and removed features between any two versions. Rolling back means publishing an older version again. Every step is audited.

**Sync to robots.** A published version is compiled into a signed map bundle containing:

- the occupancy grid, once a grid of trust `planning` exists (display grids go in no bundle, ADR-0049);
- a keep-out mask, with virtual walls and no-go zones rasterized;
- a speed mask;
- the route graph, POIs and docks;
- a version number and checksum.

Robot Link pushes the bundle over the config channel. Robots download it, verify it, load it and acknowledge, and the console shows which version each robot is running. A robot on an older version than a route needs cannot be dispatched on that route. Robots in the middle of a mission switch at the end of the mission, except for a new no-go zone or virtual wall: those apply immediately, after an operator confirms.

**Until signed bundles reach robots (F-15a).** Today's robots follow their route graph file. A published version is a graph file generated by the platform, stamped with its Map and version, and given to one robot at a time with its own window of node ids; the latest handover is shown as the robot's "Version given" (ADR-0053). A route dispatch's graph file uses the version's reserved window and is not a handover; the robot's latest written delivery is its "Version on robot" (F-18a, ADR-0062). Speed zones compile into the file: graph edges whose corridor touches a speed zone are written at the zone's limit. Walls and no-go zones produce no file content; they block publishing any graph edge or node that crosses them. Off the graph, and on a path's first hop, the robot is not limited, and the editor says so for each zone kind (ADR-0054). Docks are a role on a route node; node 0 is the robot's recovery home. Node height comes from a multi-level ground index derived with the display grid. A robot's own graph edits come back as a robot review: compared with its base version and the draft, and applied change by change. POIs are not written into the graph file (F-15b): a publish that changes only POIs changes only the file's stamp.

**Enforcement and safety.** The keep-out and speed masks feed the robot's own navigation stack: the ROS 2 Nav2 keep-out and speed filters, or the Unitree equivalent through the robot adapter. Platform validation is a planning aid. The robot's local planner and obstacle detection remain responsible for safe motion. Virtual zones do not replace physical barriers or permits in hazardous areas such as ATEX zones.

**Temporary closures.** An operator selects a corridor or draws an area ("blocked until 14:00"). It goes to robots immediately as a live constraint, without a new map version. Inspection and Meet & Greet route planning avoid it, and it expires on its own.

**Phasing.** The 2D editor, validation, versions, robot sync and temporary closures are in phase 1. Phase 2 adds placing POI targets on the 3D point cloud, and geo-referencing outdoor maps to aerial imagery with control points. Real-time co-editing comes in phase 3.

## Route planner

Routes are planned in a **Route planner** workspace, separate from the map editor but drawn on the same map canvas. The platform plans the global route. The robot follows it and, when its way is blocked, re-plans locally within limits set per route, with or without a connection to the platform.

*Table 14 - Where route planning lives*

| Option | For | Against | Decision |
| --- | --- | --- | --- |
| Inside the map editor | One place for everything drawn on a map | Mixes two jobs with different owners and lifecycles: maps change rarely and publish a site-wide map version; routes change daily, belong to missions and are versioned on their own. Every route edit would draft a new map version | Not chosen |
| Route planner workspace on the shared map canvas | Own permissions, versions and checks; operators plan without map-edit rights; same canvas, layers and tools as the map editor, one click apart | A second workspace to build, though the canvas and layers are shared | **Chosen** |
| Planning only on the robot | Works offline by design | No fleet view, no review before dispatch, no shared route versions for reports and run-to-run comparison | Not chosen; the robot re-plans only locally (below) |

The map editor stays the site's world model: walls, zones, the route graph, POIs, docks and places. The route planner shows those layers read-only, with a link that opens the same spot in the map editor. Meet & Greet routes are planned automatically by the same engine for each guest request; operators see and change them live on the robot dashboard and the live map.

**Planning a route.** Operators and site managers plan in Routes (under Missions once F-18 adds it):

1. Choose the site, map version and robot model. The model sets the footprint, maximum speed and step height used for planning. Set the start dock and the end dock.
2. Select POIs on the map (click or lasso), from the asset list or by tag, or start from an existing route.
3. Press **Auto-plan**. The engine orders the POIs and draws the path.
4. Review the result: the route line with direction arrows, numbered stops, distance and time per leg, total duration, battery estimate with reserve, speed zones along the way, and any warnings.
5. Adjust it: add a via-point on a leg (a route-graph node the leg passes through), reorder stops in the list or by dragging, lock a leg so re-planning keeps its stop right after the one before it, and re-plan the unlocked stops. Each change looks up only the legs it touches. Undo, redo, and compare with any published version. The POI's stop heading is shown read-only; stop or pass-through comes with dispatch (F-18) and the corridor width per leg with on-robot re-planning (F-19).
6. Validate and publish a route version, then dispatch it now or on a schedule.

Validation runs the map editor's checks plus route checks: every leg clear of keep-out areas and temporary closures, every POI reachable at its approach pose, the battery reserve kept, and the route finished inside its time window.

**Auto route creation.** The planning engine runs on the platform:

1. **Planning space.** The route graph where the site defines one; elsewhere a cost grid built from a grid of trust `planning` and inflated by the robot's footprint (with display grids, the route graph only; ADR-0049). Keep-out areas are forbidden, speed zones add cost, and temporary closures are removed.
2. **Stop order.** The order of POIs that minimizes total time, keeping fixed first and last stops, time windows ("after the kiln stops at 14:00"), required order, and a charging stop when the battery would fall below reserve. It uses the OR-Tools routing solver.
3. **Paths.** A\* search between consecutive stops, ending at each POI's inspection pose, then smoothed inside the corridor.
4. **Estimates.** Time per leg from speed limits and capture durations; energy from the robot model's profile.
5. **Result.** A route version: ordered stops with their tasks, a path per leg, corridor width and speed per segment, time and energy estimates, and the validation report.

The engine runs in `worker` on its own high-priority queue, so planning never waits behind analysis jobs. The same engine plans Meet & Greet routes and re-plans around temporary closures.

**Phase 1 engine (F-16, ADR-0058).** Until a map has a grid of trust `planning`, steps 1–5 run on the published route graph only. Time per hop comes from the version's compiled edge speeds, else its assumed robot speed; blind edges cost twice as much and warn; one-way edges are kept. Each published version gets stored travel tables (least time, next hop, and the robot's own breadth-first route for every pair of nodes), built by a job at publish and at import. Paths follow the least-time next hops; a leg's anchors mark where the robot's own route would leave the plan, so a mission sends one navigate step per anchor. Stop order is exact up to 12 POIs and uses OR-Tools above. Estimates are travel time only: energy and capture time are shown as not estimated until the robot specs confirm them. The engine answers two kinds of request:

- **A leg**, while a person drags a stop: `api` reads it from the stored tables at once.
- **A plan** for a set of POIs: a job on plan-only worker slots (polled every 200 ms, killed after 15 s, never retried), whose result arrives as a live event. Unreachable POIs are dropped with a reason. A plan is a proposal on the site's current map version; publishing it as a route version is the next step.

**Routes and validity (F-17a, ADR-0059).** A route has at most one draft, held by one person under the map editor's lease, and immutable versions (r1, r2, …). Publishing recomputes every leg on the site's current map version, refuses when the path or anchors differ from what the person saw, and stores the server's legs with the map version and engine version. Tenant admins and site managers publish; operators can try plans but keep none. A route version is planned on one map version and is valid on later versions of the same Map as recorded: the first time someone (or, later, dispatch) asks, `api` walks the stored legs on that version's travel tables and stores the answer once. A route needs a re-plan when a hop is gone or its blind setting changed, the robot's own search would leave the path at a different node, or a stop, dock or POI is gone; a speed-only change keeps it valid with the new travel time shown. A route on a replaced Map reads as needing a re-plan. Dispatch (F-18) uses a route version only where it is valid on the map version the robot was given.

**Route editing (F-17b, ADR-0060).** A via-point is part of its leg: the leg becomes the least-cost path through each via-point in order, joined into one node list, with its anchors worked out over the whole list, so nothing new is sent to the robot and validity needs no new rule. In normal driving the robot passes the via-point; during on-board recovery it may not, so a via-point is a preference, not a barrier, and keeping a robot out is a no-go zone. A lock keeps a stop right after the one before it, and adding a via-point locks its leg; "Re-plan unlocked" orders the free stops while each locked chain stays together, merged into one unit before the solver, whose drop penalty counts its stops. A chain a plan cannot drive is left in the draft, never unlocked. One rule covers edits next to a lock: an edit that changes either end of a locked leg unlocks it and removes its via-points, with a notice and undo. Undo and redo keep what the person chose; compare shows stops added, removed and moved, distance and time, and changed legs against any published version.

**Transfer to the robot.** Dispatch sends a mission package over Robot Link: the route version, the map version it was planned on, the deviation policy and a signature. The robot must already hold the signed map bundle for that version; if it does not, `robot-link` sends the bundle first, and the platform does not dispatch until the robot confirms it. The robot verifies the signature and the map version, stores the package in the mission executor and acknowledges. **Until the native agent (F-18a, ADR-0062)**, behind the shim, a Dispatch on a published route version (`robots.command`) checks the robot (online, delivery-capable shim, signing key, model, sensor kit, not busy, the Map's point cloud in its registry) and the version (`valid` on the site's current version), compiles today's legacy mission file (`relocate` at node 0, one `navigate` per anchor, `measure` with the POIs' effective capture settings and converted aims, the thermal range chosen at dispatch) and delivers it with the current version's graph file as a signed offer; `robot-link` sends the dispatch command once the robot has written both files. The run is created at dispatch and ends failed with a reason on explicit evidence only.

**On-robot re-planning.** The robot works with two layers. The route is its global path. Its local planner (the Nav2 controller, or Unitree navigation through the robot adapter) steers around small obstacles inside the corridor without changing the route. When a leg is blocked, the robot re-plans that leg on board, on the same map, keep-out mask and known closures.

*Table 15 - On-robot re-planning*

| Situation | Online | Offline |
| --- | --- | --- |
| Small obstacle inside the corridor | Steer around it; the route does not change | Same |
| Leg blocked longer than the wait time (default 20 s) | Re-plan the leg on board within the detour limit (default twice the leg length or 50 m more); apply it and report a deviation. Where the policy requires approval, for example in ATEX areas, wait for the operator | Re-plan within the detour limit and continue; record the deviation |
| No path within the detour limit | Ask the platform: it re-plans with fleet knowledge (closures, other robots), or the operator chooses skip POI, wait or return | Follow the policy: an inspection skips the POI with a reason and continues; Meet & Greet tells the guest and returns to reception |
| Link lost during a mission | — | Continue the route and record everything for upload |
| Battery below reserve | Return to the nearest dock on the shortest safe path | Same |

The robot never enters a keep-out area, never exceeds a speed zone, never drops a POI without recording the skip and its reason, and never changes the published map.

**Revisions and reconciliation.** A change made on the robot becomes a local revision of the current run only (for example `r3.L1`); the published route version does not change. Platform patches name the revision they build on. If the robot has already moved to a local revision, it rejects the patch with its current revision and position, and the platform re-plans from there. On reconnect the robot uploads the path it actually drove, each deviation, and each blocked spot with a LiDAR snapshot. The console shows them on the live map and in the mission report, and proposes a temporary closure or a map change to the site manager, who accepts or dismisses it. Nothing changes the published map without a person.

**Phasing.** Phase 1: the route planner workspace, auto route creation, manual edits, route versions, transfer with the map, on-robot re-planning under the deviation policy, and reported deviations with map-change proposals. Phase 2: splitting a set of POIs across several robots, travel times learned from past runs, and multi-floor routes with lifts. Phase 3: fleet traffic coordination, so two robots never meet head-on in a narrow corridor.

## Inspection missions, upload and data integrity

An inspection is a route of waypoints with points of interest (POIs), each with sensor tasks; a mission run is one execution of that route. Every capture is tracked from the robot to the report, and the robot deletes nothing until the platform has verified it.

**Building blocks**

- **Route**: ordered waypoints with POIs attached, planned on one map version and valid on later versions as recorded (ADR-0059); planned and versioned in the route planner.
- **POI**: an asset or location ("Pump P-101 bearing") at one route node, its aim (ADR-0057), and one **inspection task** per sensor slot its aim captures with.
- **Inspection task** (F-15d, ADR-0061): implicit for every capturing slot: the slot's sensor type's single POI action with the descriptor's defaults. Site managers and tenant admins change its parameters (capture settings, for example emissivity) per slot per POI in the map draft; the draft keeps only changed values, and each published version stores the changed values, the full effective values and the descriptor version. Parameters the robot sets once per run (the thermal range) are not POI settings; F-18 makes them route or run settings. Where analysis runs (robot, platform worker, GPU worker or external worker) and the thresholds per output are analysts' settings outside map versions (F-22), as are radiometric corrections of captures already taken.
- **Mission run**: status `Planned → Dispatched → Running ⇄ Paused → Completed | Aborted | Failed`. F-18a writes it for route dispatches (moved forward by `robot-link` from what the robot reports, with a reason when a run fails or is aborted); `Planned` waits for F-18c's schedules, and runs a robot starts itself have no mission status. Each POI moves `Pending → Captured → Uploaded → Analysed → Reviewed`, or `Skipped` with a reason such as "path blocked". F-18b works the states out on read for dispatched runs from what the robot uploaded and how the run ended, never stored (ADR-0063): `Skipped` only from the robot's own record (rule 6); a POI without a capture is otherwise Not started, Not captured, Progress unknown or, for a shim run that sent nothing, On robot, each with its reason.

**Data lifecycle**

1. **Capture (robot).** At the POI the edge agent captures each task and writes a manifest entry: run, POI, task, sensor unit, time, pose.
2. **Analyze on robot** where the task says so; results join the manifest.
3. **Queue (robot).** Files and manifest wait on disk, surviving restarts. The dock is the main upload window, and upload also runs whenever a link is available.
4. **Upload.** Small items go first (state, analyzed results, manifests), then raw files; a run's manifest is sent before the files it lists. Each file travels in chunks of up to 1 MiB on a gRPC client stream to `ingest`, on its own port and separate from the control link.
5. **Ingest.** Checks chunk and file checksums and the manifest schema; writes files to object storage and metadata to PostgreSQL; records each verified capture as ready for analysis in the same transaction; the job queue turns these into jobs (ADR-0046).
6. **Analyze on platform.** Workers claim jobs, write measurements to TimescaleDB and annotated outputs to object storage.
7. **Evaluate and report.** Thresholds raise alarms; when every POI of a run is analyzed, the mission report is generated and subscribers are notified.

**Integrity chain**

- SHA-256 per chunk, acknowledged by `ingest` individually; a lost link resumes from the last acknowledged chunk.
- SHA-256 per file. The manifest is a file on `Ingest.Upload` under the `manifest.` prefix, sent before the files it lists, append-only; the run checksum is the SHA-256 of the final manifest.
- Schema validation of every manifest entry; storage verified by a full read-back, re-hashed with SHA-256.
- The robot deletes a file only after a "verified" acknowledgement. A failure at any step triggers retransmission of the affected chunk or file.
- `upload_chunks` rows exist while a file uploads and are deleted when it is verified; `captures` and the run's manifests show what a robot still owes.

## Analysis, thresholds, alarms and reports

Analysis runs where the inspection task says: light work on the robot or platform CPUs, heavy vision on an optional GPU worker, specialist work at external partners. Results feed thresholds, thresholds raise alarms, and finished runs produce reports.

*Table 16 - Where each analysis runs*

| Where it runs | Example | How results arrive |
| --- | --- | --- |
| On the robot | Thermal hotspot detection; PPE model | With the upload |
| Platform CPU worker | Vibration spectrum; acoustic leak localization; thermal statistics | Written by the worker |
| Platform GPU worker (optional) | Object and PPE detection on high-resolution images | Written by the worker |
| External worker | Partner or customer team running its own models | Posted through the Worker API |

**Job processing.** Jobs live in tables of our own inside PostgreSQL (ADR-0050), reached only through database functions:

- A producer adds a job inside its own transaction, so the job commits or rolls back with its data.
- Workers claim a job with a lease, process it, and write results idempotently, in one transaction that also completes the job, so a repeated job does no harm.
- A failed job retries three times with exponential backoff, then becomes dead: it is kept with its last error, and the console shows dead jobs to admins (F-20).
- Each job type has its own queue, so GPU jobs wait for a GPU worker and never block CPU work.

**External worker protocol**

1. At dispatch, subscribed workers receive `job.expected`: tenant, analysis type, expected item count, estimated arrival.
2. When the data lands, `job.ready` carries the job ID and short-lived links to the inputs.
3. The worker claims the job (a lease with a timeout) and posts results with confidence scores, or posts a failure.
4. An unclaimed or expired job returns to the queue and shows as "waiting for analysis".

Notices go by webhook, or the worker polls the Worker API.

**Thresholds.** Each thresholdable output at each POI has warning and alarm levels (high, low or both) with hysteresis. Two more rule types matter for inspection: rate of change against the previous run, and deviation from the POI's own baseline (for example the median of its last 10 runs).

**Alarm lifecycle.** `Raised → Acknowledged → Assigned → Resolved → Closed`, each step recorded with user and comment. Severities are Critical, Alarm, Warning and Info. Phase 1 notifies in-app and by email, with escalation when an alarm is not acknowledged within the site's set time. Phase 2 adds webhooks to Teams, Slack and CMMS systems such as SAP PM.

**Reports**

- Mission report: every POI with captures, values, threshold status and new alarms. Generated automatically as a web page and as PDF (rendered by headless Chromium from the same page).
- Asset history: one POI's values over time, with captures side by side.
- CSV export and API access for customers' own BI tools.
- Periodic site summaries in phase 3.

## Customer data integration

Customers get their robots' raw and analyzed data into their own cloud in two ways, and can use both. The platform can **push** it into the customer's storage as open, self-describing files, or the customer's platform can **pull** it through a read-only Data API. Both are governed by integration credentials that tenant admins create, scope, rotate and revoke in the console. All of this is in phase 1.

*Table 17 - Customer data integration*

|  | Push: export to customer storage | Pull: Data API |
| --- | --- | --- |
| Who starts the transfer | The platform, when a run is analyzed or on a schedule | The customer's platform, whenever it needs data |
| Destinations or clients | Amazon S3 and any S3-compatible store; Azure Blob Storage and ADLS Gen2; Google Cloud Storage | Any HTTPS client, described by an OpenAPI 3.1 specification |
| Best for | Data lakes, BI, long-term archives | Applications that need selective queries or fast access |
| Formats | Parquet tables, original raw files, JSON manifests | Paginated JSON, signed file links, bulk export jobs in Parquet or CSV |
| The customer is told by | `export.delivered` webhook | `run.analysed`, `alarm.raised` and other webhooks |

### Push: export to customer storage

A tenant admin sets up one or more **export profiles**:

- **Destination and credentials.** Federated access is preferred over stored secrets: an AWS IAM role assumed through STS with an external ID, an Azure service principal or managed identity, or a Google service account with workload identity federation. Where a secret is unavoidable, such as an S3 access key or an Azure SAS token, it is encrypted at rest and never shown again. "Test connection" writes and deletes a probe object before the profile can be saved.
- **Scope**: which sites and robots, and which data types: raw captures, analyzed results, measurements, alarms, missions, positions and maps.
- **Trigger**: when a run is analyzed (the default); when a run is uploaded, for raw files; hourly, for positions and alarms; or a manual backfill for a date range.
- **Format**: Parquet by default, with CSV or NDJSON as options.
- **Privacy options**: face blurring applied before export; PPE images excluded unless the customer explicitly enables them.

Files are written in a Hive-style partitioned layout, so Spark, Databricks, Athena, Synapse and BigQuery external tables can read them directly:

```text
<customer prefix>/humanagi/v1/
  site=<site_id>/
    missions/date=2026-11-25/part-<run_id>.parquet
    measurements/date=2026-11-25/part-<run_id>.parquet
    alarms/date=2026-11-25/part-<batch_id>.parquet
    positions/date=2026-11-25/hour=10/part-<batch_id>.parquet
    captures/date=2026-11-25/run=<run_id>/<poi_id>/<capture_id>.<ext>
    manifests/date=2026-11-25/<run_id>.json
  _schemas/v1/<table>.json
```

**Delivery guarantees**

- Delivery is at-least-once, with stable object names, so a re-delivery overwrites the same file instead of duplicating it.
- Data files are written first and the manifest last. The manifest lists every file with its size and SHA-256, so a consumer processes a run only once its manifest exists.
- Failed deliveries retry with exponential backoff for up to 24 hours, after which the job is marked failed and the tenant's admins are alerted.
- The console shows a delivery log per run (pending, delivering, delivered, failed) with a re-send action.

**Schema versioning.** The version is part of the path (`v1`). Changes within a version are additive only. A breaking change creates `v2`, which is delivered alongside `v1` for an announced transition period. A JSON Schema and a data dictionary are published for every table.

### Pull: Data API

- **Read-only REST API** under `/data/v1`. It has its own routes, authentication and rate limits, separate from the console's API.
- **Resources**: sites, robots, missions and runs, POIs, captures, measurements, alarms, positions, and maps (versions and annotations as GeoJSON). Captures come with short-lived signed links to raw and annotated files. Measurements can be filtered by site, robot, POI, output and time range.
- **Incremental sync.** Every collection supports `updated_since` and an opaque, stable cursor, and deletions appear as tombstones, so a customer can keep an exact mirror with no gaps.
- **Paging and bulk data.** Pages are cursor-based, up to 1,000 items. Large extracts go through `POST /data/v1/exports`, an asynchronous job that returns Parquet or CSV files as signed links.
- **Webhooks.** Customers subscribe to `run.completed`, `run.analysed`, `alarm.raised`, `alarm.resolved` and `export.delivered`. Each delivery is signed with HMAC-SHA256 over a timestamp and the body, carries an event ID for deduplication, retries with backoff, and appears in a delivery log.
- **Limits.** Rate limits apply per credential and license tier; over the limit, the API returns `429` with `Retry-After`. Every response carries a request ID for support.
- **Developer experience.** The OpenAPI 3.1 specification is published, with examples in Python and TypeScript, plus a sandbox tenant with sample data.

### Integration credentials

*Table 18 - Integration credentials*

| Credential | Intended use | How it authenticates |
| --- | --- | --- |
| API key | Scripts and simple server-to-server pulls | `Authorization: Bearer hfk_live_…` over TLS |
| OAuth 2.0 client (client ID and secret) | Enterprise data platforms; the recommended option | Client-credentials grant against Keycloak; access tokens live 15 minutes |
| Webhook signing secret | Verifying that webhooks come from the platform | HMAC-SHA256 signature header |

**What each credential can access** is set when it is created and can be changed later:

- **Data scope**: sites; robots, either listed or "all robots in these sites, including future ones"; data types (raw files, analyzed results, measurements, alarms, positions, maps); optionally a start date.
- **Actions**: read-only by default; acknowledging alarms is an explicit extra permission.
- **Constraints**: a mandatory expiry date (12 months maximum by default policy), an optional IP allowlist, and a rate-limit tier.
- **No escalation**: a credential can never exceed the permissions of the admin who created it.

**Lifecycle**

- **Create.** The secret is shown once. API keys are stored only as an Argon2id hash; a short visible prefix identifies the key in lists and logs.
- **Rotate.** A new secret is issued, and the old one stays valid for an overlap window (7 days by default, configurable) so the customer can switch without downtime.
- **Revoke.** Takes effect immediately and is enforced everywhere within 60 seconds. Issued OAuth tokens are revoked too.
- **Expire.** Reminders go out 14 and 3 days before. Credentials can also be suspended and resumed.
- **Audit.** Every create, change, rotation and revocation is recorded, plus a daily access summary per credential: requests, data volume, last use, last IP address. Unusual patterns, such as a sudden volume spike or a new source network, raise an alert.

Only tenant admins manage credentials and export profiles; site managers can be allowed to do so for their own sites by tenant policy. Super admins can switch integrations on or off per license.

**Components.** An `exporter` container (Python: pyarrow for Parquet, plus the AWS, Azure and Google storage SDKs) consumes export jobs from the queue and also sends webhooks. It also sends application emails. It and `keycloak` are the only containers with outbound access, each limited to configured targets (ADR-0028). The Data API runs inside `api` under its own route prefix, authentication plugin and rate limiter, and can move to its own container when load requires.

## Meet & Greet navigation

The platform owns the building's directory and route graph. The robot asks where to go, and the platform answers with a route it can change while the robot walks. Speech and dialogue stay on the robot or a separate voice service; the platform receives only the resolved intent.

**What the platform stores per site**

- **Places**: rooms, desks, reception, lifts; each linked to a waypoint and given aliases ("Spring", "big meeting room", "room 2.14").
- **People**: name, aliases, default place. In phase 2, today's meeting room comes from Microsoft 365 or Google calendars.
- **Route graph**: waypoints as nodes and allowed paths as edges with a cost. Edges and nodes can be closed temporarily, and waypoints can be marked as stops (for example a showcase with a 30 s presentation) or pass-through.

**Request flow**

1. A guest tells the robot what they need, and the robot's dialogue service turns it into an intent such as `go_to {query: "meeting with Jane Doe"}`.
2. The robot sends a `ResolveRequest` over Robot Link. The platform matches the query against people and places (fuzzy matching on names and aliases) and returns the destination, or two or three candidates for the robot to confirm with the guest.
3. The platform plans the cheapest open path through the route graph and sends it as a route with a revision number.
4. The robot drives between waypoints with its own local planner and reports progress: current segment and ETA.
5. On arrival it reports `arrived`, then returns home or takes the next guest in the queue.

**Changing a route live.** An operator, a rule or the platform can patch the active route:

- skip a stop, or pass through it without stopping;
- insert a waypoint;
- change the destination;
- close an edge ("corridor B blocked").

The platform re-plans from the robot's current segment and sends a `RoutePatch` with the next revision, which the robot acknowledges before following. Example: on the route 2 → 3 → 4, "don't stop at 3" keeps the path but drops the stop. "Avoid 3" re-plans 2 → 4 directly if that edge exists, or along the next cheapest path.

**Privacy.** No faces or voice recordings are stored by default; only the resolved request, the route and the outcome are logged.

## Data model and storage layout

About thirty core entities cover both robot roles, maps and customer integrations. Every tenant-owned table carries `tenant_id` under row-level security. Measurements and telemetry are TimescaleDB hypertables.

*Table 19 - Core entities*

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
| Robot | display name, model, serial, role (inspection or guide), current certificate, legacy name, retired | Site |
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
| Waypoint, Edge, Zone | geometry, kind, stop or pass-through, open or closed; F-13's route graph (`route_nodes`: robot node ids, PointZ, quaternion, neighbours, dock; `route_edges`: length, direction, cost factor, the edge's own `blind` and `speed`; compiled speeds are in `map_versions.edge_settings`) | MapVersion |
| POI | asset name, inspection pose, tags | MapVersion |
| Route, RouteVersion | F-17a: a named route per site (`routes`) and its immutable versions (`route_versions`): ordered stops (POI and node, with F-17b's lock and via-points per leg), the end leg's lock and via-points, the server's legs (nodes, anchors, F-16 hops), map version, engine version, robot model, docks, length and time, the plan it came from, note; tasks are on POIs (F-15d), corridor and deviation policy come with F-19 | Site |
| RouteDraft | F-17a: a route's working copy (`route_drafts`): document (with F-17b's locks, via-points and the Map they were chosen on), revision, the F-15a lease columns, state (editing, closed); no base version | Route |
| RouteValidity | F-17a: a route version's validity on a map version (`route_validity`): engine version, state (valid, needs replan), reasons, notes, travel time; computed on first read and stored once; written only through `app.route_validity_put` | RouteVersion |
| RouteTravelTables | F-16: a published version's travel tables (`route_travel_tables`): engine version, status (ready, too large, failed), node count, the tables (least cost, travel time, next hop, the robot's BFS parent, arcs) or the error code; built by a job, rebuilt when stale | MapVersion |
| RoutePlan | F-16: a plan request and its result (`route_plans`): site, Map, version, robot model, requester, request, state (pending, ok, ok with warnings, infeasible, failed), reason, result, job; deleted 7 days after it finishes | Site |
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
| Alarm, AlarmEvent | severity, state, assignee; each lifecycle step | Measurement or Robot |
| Place, Person | aliases, linked waypoint, calendar link (phase 2) | Site |
| GuideRequest | query, resolved place, route revisions, outcome | Robot |
| Command | type, payload, expiry, state, ack time, issued by | Robot |
| TelemetrySample *(hypertable)* | time, pose, battery, activity, link type | Robot |
| RobotStateChange *(hypertable)* | time, connected, site, activity, maintenance, paused, error, run, mission result, progress and its unit (waypoint or step, F-18b), changed fields, gap mark | Robot |
| RobotEvent *(hypertable)* | time (happened), received time and order, previous-boot mark, site, event ID, type, run, node ID and name, capture ID, reason, gap mark | Robot |
| AuditEvent | chain (tenant), sequence, time, actor kind and ID, on behalf of, request ID, action, stage, target, reason, details, previous hash, hash, hash version | Tenant |
| PlatformAuditEvent | the AuditEvent fields without a tenant; one platform chain | Platform |
| AuditHead | chain head (sequence, hash) and verification status | Tenant |
| MapBundle | map version, keep-out and speed masks, checksum, signature, robot acknowledgements | MapVersion |
| TemporaryClosure | edge or area, reason, expiry, created by | MapVersion |
| MapZone, MapNote | F-15a: a published version's zones (kind wall, no-go or speed; geometry; speed limit; optional height band; name) and notes; dock roles live on `route_nodes` | MapVersion |
| MapVersionExtras | F-15a: a version's unknown graph-file keys, in file order, written back into generated files; insert-only | MapVersion |
| MapDraft | F-15a: one per Map; the working document (jsonb), revision, base version, holder, lease and fencing number, state (editing, publishing, closed) | Map |
| MapPublish | F-15a: a publish request: the parked file and rows, the site's version when requested, acknowledgements, state, failure reason | Map |
| MapHandover | F-15a: a version given to a robot (export or accepted review) with its node-id window; the latest is the robot's base; append-only | Map + Robot |
| RobotReview | F-15a: a robot's changed graph file, its base version and source, state (proposed, accepted, dismissed, superseded, expired); bytes cleared when resolved | Map + Robot |
| MapPoi | F-15b: a POI's placement in a published version (`map_pois`): stable POI id, route node (one POI per node), site, name, sensor platform type and major, aim steps; F-15d: capture settings per capturing slot (`tasks`: action, changed values, effective values, descriptor version; ADR-0061); append-only | MapVersion |
| PoiLink | F-15b: a verified capture's link to a POI (`poi_links`): POI and version, or none; method (POI id, node in the version given, node in the version current then); reason when unmatched; written once by a worker sweep | Capture |
| IntegrationCredential | type (API key or OAuth client), name, prefix, secret hash, scopes, sites, robots, data types, expiry, IP allowlist, status, created by, last used | Tenant |
| ExportProfile | destination type, bucket or container, prefix, credential reference (encrypted), scope, trigger, format, privacy options | Tenant |
| ExportDelivery | run or batch, files, bytes, attempts, status, delivered at | ExportProfile |
| WebhookSubscription, WebhookDelivery | URL, events, signing secret, status; attempts, response code, time | Tenant |
| RouteDeviation | run, local revision, location, reason, as-driven path, LiDAR snapshot, proposal status (proposed, accepted, dismissed) | MissionRun |

Analysis jobs live in the job tables (ADR-0050); each job references its capture or run. Until F-20 relays them (ADR-0046), a verified capture has an `analysis_ready` row.

**Hypertables.** Chunk interval 1 day; compression after 7 days; retention from the tenant's license tier (default 12 months). Telemetry samples, robot state changes and robot events are exceptions: kept 90 days and not compressed, because TimescaleDB, in the version pinned, refuses compression on tables with row-level security (ADR-0052). Continuous aggregates hold hourly and daily roll-ups for trends and reports.

**Object storage layout**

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

## APIs and contracts

Seven interfaces, each for one kind of client, all versioned. REST is described in OpenAPI (generated from Fastify schemas), gRPC in protobuf packages with semver, and MQTT (phase 2) in AsyncAPI.

*Table 20 - APIs and contracts*

| Interface | Client | Transport | Examples |
| --- | --- | --- | --- |
| REST API | Console, customer integrations | HTTPS; console: session cookie (backend-for-frontend, D-39); integrations: API keys or OAuth tokens | `GET /v1/sites/{id}/robots`, `POST /v1/missions`, `POST /v1/robots/{id}/commands`, `POST /v1/alarms/{id}/ack`, `POST /v1/sites/{id}/routes/{routeId}/versions/{n}/dispatches`, `GET /v1/sites/{id}/runs/{runId}` (F-18a), `GET /v1/sites/{id}/runs/{runId}/progress` (F-18b) |
| Live updates | Console | WebSocket, subscribed per site or robot | `robot.pose`, `robot.state`, `mission.progress`, `guide.progress`, `alarm.raised`, `site.run.changed` (F-18a) |
| Worker API | External analysis workers | HTTPS with a service token; webhooks for notices | `GET /v1/jobs?state=ready`, `POST /v1/jobs/{id}/claim`, `POST /v1/jobs/{id}/result` |
| Robot Link | Robots | gRPC over mutual TLS; robot-initiated bidirectional stream | `RobotLink.Connect` carrying `Envelope` messages |
| Upload | Robots | gRPC over mutual TLS; client stream with acknowledgements | `Ingest.Upload`; `Ingest.Fetch` for delivered files (F-18a) |
| Data API | Customer data platforms | HTTPS; API key or OAuth 2.0 client credentials; read-only | GET /data/v1/measurements?site=…&updated\_since=…, GET /data/v1/captures/{id}/file, POST /data/v1/exports |
| Webhooks (outbound) | Customer systems | HTTPS POST, HMAC-SHA256 signed | run.analysed, alarm.raised, export.delivered |

```protobuf
service RobotLink {
  // Robot opens and keeps this stream; commands come down the same stream.
  rpc Connect(stream Envelope) returns (stream Envelope);
}

service Ingest {
  // One stream per file; one ack per chunk; final ack after verification.
  rpc Upload(stream Chunk) returns (stream ChunkAck);
}

message Chunk {
  string run_id = 1;
  string file_id = 2;          // from the run manifest
  uint32 index = 3;
  bytes data = 4;              // up to 1 MiB
  bytes sha256 = 5;
  bool last = 6;
  bytes file_sha256 = 7;       // last chunk; any chunk for an early VERIFIED
  uint64 file_size = 8;        // as file_sha256
}
```

Each chunk is answered `RECEIVED` or `REJECTED` with a reason; the last chunk is answered `VERIFIED` after read-back, and any chunk of a file already verified is answered `VERIFIED` without storing it again (`packages/proto/README.md`, "Uploads"; ADR-0005 amendment).

**Phase 2 MQTT topics** (`{t}` tenant, `{r}` robot). Payloads are the same protobuf `Envelope`.

*Table 21 - MQTT topics*

| Topic | Direction | Content |
| --- | --- | --- |
| `v1/t/{t}/r/{r}/state` | Robot → platform | State snapshot (retained); Last Will sets offline |
| `v1/t/{t}/r/{r}/pose` | Robot → platform | Position messages |
| `v1/t/{t}/r/{r}/events` | Robot → platform | POI reached, capture done, arrived, resolve requests |
| `v1/t/{t}/r/{r}/cmd` | Platform → robot | Commands and route patches |
| `v1/t/{t}/r/{r}/cmd/ack` | Robot → platform | Accepted, rejected with reason, completed |
| `v1/t/{t}/r/{r}/config` | Platform → robot | Descriptor, map and driver versions to apply (retained) |

Upload stays on `Ingest.Upload` in phase 2; it never moves to MQTT.

## Technology stack

One language for product code (TypeScript) and one for analysis (Python), on components that run the same in our cloud and on a customer's server.

*Table 22 - Technology stack*

| Layer | Choice | Phase |
| --- | --- | --- |
| Console | React and TypeScript, built with Vite; TanStack Router and TanStack Query; HumanAGI Fleet design system | 1 |
| Maps in the console | deck.gl (orthographic, map-frame coordinates) for 2D; three.js with an octree point-cloud loader for 3D | 1 / 2 |
| Web server | Nginx (TLS, static files, reverse proxy) | 1 |
| API | Fastify, TypeScript; schema validation and OpenAPI generation | 1 |
| Robot Link and Ingest | Node.js gRPC servers, TypeScript | 1 |
| Analysis workers | Python; CUDA on the optional GPU worker | 1 |
| Database | PostgreSQL 17, TimescaleDB (Community), PostGIS | 1 |
| Job queue and live events | Job tables in PostgreSQL (ADR-0050); PostgreSQL LISTEN/NOTIFY | 1 |
| Object storage | S3 API; RustFS 1.0 bundled (pinned 1.0.x), or the customer's S3 | 1 |
| Identity | Keycloak | 1 |
| Backups | pgBackRest; object-store copy | 1 |
| PDF reports | Headless Chromium rendering the report page | 1 |
| Deployment | Docker Compose, `humanagi` tool, signed images, offline bundles | 1 |
| Edge | Jetson (Orin class), Ubuntu, ROS 2, Unitree SDK2; sensor drivers | 1 |
| Robot messaging | MQTT broker (Mosquitto, EMQX or NATS); LoRaWAN network server (such as ChirpStack) | 2 |
| Monitoring | Prometheus, Grafana, Loki | 2 |
| Kubernetes (optional) | Helm chart from the same images; PostgreSQL and object storage outside the cluster | 2–3 |
| Map editor | deck.gl editable layers; server-side validation with PostGIS; signed map bundles | 1 |
| Customer data export | Python exporter: pyarrow (Parquet), AWS, Azure and Google Cloud storage SDKs | 1 |
| Route planning | Python planning engine in worker: OR-Tools routing solver, A\* on the route graph and cost grid; on the robot: Nav2 planner and controller, or Unitree navigation through the robot adapter | 1 |

## Risks

Four risks stay at medium after mitigation and need attention in the pilot: the single host in phase 1, the bundled object store, privacy in PPE images, and a breach through the factory network.

*Table 23 - Risks*

| # | Risk | Likelihood | Impact | Mitigation | Residual |
| --- | --- | --- | --- | --- | --- |
| R1 | Factory Wi-Fi drops during missions | High | Medium | Offline mission execution, store-and-forward, dock upload window | Low |
| R2 | Single-host failure in phase 1 | Medium | High | WAL archiving, tested restores, robots buffer data; warm standby in phase 2 | Medium |
| R3 | Bundled object store (RustFS, GA since Sept 2026) shows defects or security issues | Medium | High | S3-only code paths, pinned versions, pilot test suite, security advisories watched, customer S3 option, backups; SeaweedFS as the fallback | Medium |
| R4 | PPE images of employees raise privacy objections | Medium | High | Optional face blurring, per-tenant retention, agreed legal basis per customer | Medium |
| R5 | Protobuf contract breaks between edge and platform | Medium | High | Semver packages, compatibility tests in CI, version in every envelope | Low |
| R6 | gRPC-to-MQTT migration costs more than planned | Medium | Medium | One envelope, reliability at application level, Robot Link as the only robot-facing service | Low |
| R7 | Jetson too weak for edge analysis | Medium | Low | Tiered analysis; GPU worker on the platform | Low |
| R8 | Analysis backlog after long patrols | Medium | Medium | Per-type queues, extra workers, queue-depth alerts | Low |
| R9 | Stop request mistaken for an emergency stop | Medium | Critical | Labelling next to the button, operator training, hardware E-stop procedures | Low |
| R10 | Breach through the factory LAN or a robot | Low | Critical | Mutual TLS, no inbound path to robots, segmentation, audit | Medium |
| R11 | Operator dispatches the wrong mission or robot | Medium | Medium | Confirmation dialogs, cancel, audit | Low |
| R12 | Mobile data costs on 4G | Medium | Low | Configurable position rate, compact messages | Low |
| R13 | Unitree SDK changes or model differences | Medium | Medium | Robot adapter isolates brand-specific code | Low |
| R14 | TimescaleDB license terms change | Low | Medium | Current terms allow our use; fallback to native PostgreSQL partitioning | Low |
| R15 | A customer leaks an integration credential | Medium | High | Narrow scopes, read-only default, expiry, IP allowlist, revocation within 60 s, anomaly alerts | Low |
| R16 | Customer storage unavailable or misconfigured | Medium | Medium | Connection test on save, 24 h retries, admin alerts, re-send and backfill | Low |
| R17 | A virtual zone is treated as a physical safety barrier | Low | Critical | Robot-enforced masks, labelling in the editor, site procedures and physical barriers for hazardous areas | Low |
| R18 | An offline detour takes a robot somewhere unsuitable, such as a doorway or a busy aisle | Medium | Medium | Keep-out mask enforced on the robot, detour limit, approval required in sensitive areas, deviations reviewed after reconnect | Low |
| R19 | An auto-planned route is valid on the map but impractical on site | Medium | Low | Review and edit before publishing; time windows and stop options; travel times learned from past runs in phase 2 | Low |

## Open questions

None of these blocks phase 1 design work; each has a default the design already assumes.

- [ ] **Product name and logo.** Default: "HumanAGI Fleet" as a working name.
- [ ] **Bundled object store.** RustFS is chosen; the pilot must pass multipart upload, per-part checksums, versioning, lifecycle rules, backup and restore before the first customer install. Fallback: SeaweedFS.
- [ ] **Recovery targets.** Confirm the phase 1 recovery point (≤ 15 min) and recovery time (one working day) with the first customers.
- [ ] **Raw-data retention tiers.** Which tiers to sell, and their limits per license.
- [ ] **Air-gapped installs.** Whether any customer needs fully offline updates and licensing from day one (supported by the offline bundle).
- [ ] **Privacy for PPE detection.** Legal basis and face-blurring rules agreed with each customer (also for exports).
- [ ] **Pilot targets.** Export delivery (≤ 15 min), Data API p95 (< 500 ms), route planner targets and deviation-policy defaults — confirm in the pilot.
- [ ] **Phase 2 MQTT broker.** Mosquitto, EMQX or NATS.
- [ ] **Robot product images.** Written permission from Unitree before A2/G1 images ship in the product or marketing.
- [ ] **RobotModel fields.** Confirm footprint, speed, step height and energy profile fields with the robot specs (team input 4).

## Decision log

This design is based on 39 decisions (D-25 and D-30 were decided in backlog item F-00, D-37 in F-03, D-38 in F-01, D-35 in F-05, D-31, D-32, D-34, D-36 and D-39 in F-04, D-33 in F-31). For each one there is an accompanying Architecture Decision Record (ADR) file, with its context, why the decision was made and the alternatives considered or rejected.

*Table 24 - Decision log*

| ID | Decision | Phase |
| --- | --- | --- |
| D-01 | Docker Compose for every install in phase 1; an optional Helm chart for Kubernetes in phase 2 or 3 | 1–3 |
| D-02 | One host per install in phase 1; warm standby in phase 2 | 1–2 |
| D-03 | The robot always opens the connection to the platform | 1 |
| D-04 | Robot link: gRPC in phase 1, MQTT in phase 2, same protobuf envelope | 1–2 |
| D-05 | Upload: gRPC chunked stream with SHA-256 and ACK per chunk and a run checksum | 1 |
| D-06 | Commands carry ID, expiry, acknowledgement and revision; Stop is a software stop request, not an E-stop | 1 |
| D-07 | Console: React and TypeScript, built with Vite, served as static files by Nginx | 1 |
| D-08 | Backend: Fastify API in TypeScript, one API for console, workers and integrations | 1 |
| D-09 | PostgreSQL 17 with TimescaleDB and PostGIS; row-level security | 1 |
| D-10 | Job queue in PostgreSQL tables of our own (ADR-0050); 3 retries with backoff; dead jobs kept | 1 |
| D-11 | Internal live events via PostgreSQL LISTEN/NOTIFY in phase 1; the MQTT broker takes over in phase 2 | 1–2 |
| D-12 | Object storage through the S3 API; bundled store is RustFS 1.0 (Apache 2.0), version-pinned and validated in the pilot | 1 |
| D-13 | Identity: Keycloak (OIDC, SSO, MFA) with roles from day one | 1 |
| D-14 | Multi-tenant: tenant and site on every record, enforced by row-level security | 1 |
| D-15 | New sensors added by descriptor, without platform code changes (POI capture settings per sensor slot: ADR-0061) | 1 |
| D-16 | Inspection review lives in the console; Grafana only for operations (phase 2) and engineering (phase 3) | 1–3 |
| D-17 | Heavy vision analysis runs on an optional GPU worker | 1 |
| D-18 | No fixed limit on robots per site; retention and storage set per license tier | 1 |
| D-19 | Localization stays on the robot; positions over Wi-Fi and 4G/5G, LoRaWAN in phase 2 | 1–2 |
| D-20 | Robot ROS 2 network isolated; the edge agent is the only bridge | 1 |
| D-21 | Customer data is delivered by push export (Parquet, raw files and manifests to S3, Azure or Google Cloud) and by a read-only Data API | 1 |
| D-22 | Integration credentials (API keys, OAuth clients) are scoped by site, robot and data type, expire, rotate, and can be revoked within 60 s | 1 |
| D-23 | Maps are edited in the console and published as versioned, signed bundles that robots enforce through keep-out and speed masks | 1 |
| D-24 | Routes are planned in a route planner workspace on the shared map canvas, separate from the map editor; the platform plans the global route, and the robot re-plans locally within a deviation policy, online or offline (route versions and validity across map versions: ADR-0059; via-points and locked legs: ADR-0060; mission delivery behind the shim: ADR-0062) | 1 |
| D-25 | Monorepo layout and tooling: pnpm workspaces with a catalog, Node.js 24, TypeScript 6.0 strict, Python 3.12 with uv, dbmate forward-only SQL migrations, pinned image tags, repository checks in `tools/` run in CI; `nginx` publishes ports through an `edge` network with IP masquerade disabled | 1 |
| D-26 | One shared Keycloak realm for every install; each tenant is a Keycloak Organization; the API maps the token's organization to the tenant and checks RoleGrant before setting row-level security | 1 |
| D-27 | Each install has its own robot CA (offline root, intermediate on the host), one-year robot certificates issued by enrollment and revocable within 60 s, and separate signing and master keys (the signing key signs delivery offers, reaching robots at enrollment: ADR-0062) | 1 |
| D-28 | Outbound network access by per-container allow-list: only `exporter` and `keycloak`, each to configured targets; application emails are sent by `exporter` | 1 |
| D-29 | Robot protocol v1: fixed Envelope and field numbers; existing messages carried over where clean, replaced with a recorded reason where they fail the inputs check; today's agent reaches the platform through a robot-side shim; fields 30–39 for the config path (ADR-0041; deliveries at 18, 30 and 31: ADR-0062) | 1 |
| D-30 | TLS 1.3 with certificate verification on every network hop between containers, issued by a per-install internal service CA; the only plain-HTTP listener is Nginx port 80, which only redirects to HTTPS | 1 |
| D-31 | The super admin acts on the platform only (tenants, licences, the sensor catalogue, creating tenants and inviting their admins); tenant data only through support access; the grant lives in PostgreSQL; a platform session needs the stated intent and the grant; one authority per session | 1 |
| D-32 | MFA by API-driven step-up for the super admin and tenant admin: a second-factor sign-in, or an immediate step-up after a password sign-in; the API keeps the factor's age; admin routes declare the requirement and startup refuses a route without it | 1 |
| D-33 | Invitations: a link without a secret plus a one-time code (a Keycloak temporary password) shown once; one expiry on the membership; codes only for unused accounts owned by the tenant; email domains per tenant; site managers invite operators, analysts and viewers on their own sites | 1 |
| D-34 | Tenant provisioning across Keycloak and PostgreSQL by one resumable service in a one-shot container, used by the bootstrap commands and later the F-39 screen; a tenant is usable only once `active` | 1 |
| D-35 | Audit log: one hash chain per tenant plus a platform chain, written only by database functions in the same transaction as the change, and anchored outside the database by a log line and an anchor file copied off the host; Keycloak's own login and credential events stay in its event store | 1 |
| D-36 | Keycloak realm configuration applied by an idempotent TypeScript script on every install and upgrade, with its own admin client after the first run; it owns named objects only and overwrites them on every run | 1 |
| D-37 | Database roles: schema owner and tenant role never log in; tenant tables reachable only through one entry point that switches to the tenant role and sets the tenant per transaction; policies fail closed | 1 |
| D-38 | Console components: shadcn/ui on Base UI, styled with Tailwind on per-role hf- token names; reserved colours only in tones.ts; Storybook with axe in both themes | 1 |
| D-39 | Console session: the API is the console's OIDC client (backend-for-frontend); the browser holds only an httpOnly session cookie; the session stores verified claims only, never a token; switching tenant or authority is a new sign-in | 1 |
