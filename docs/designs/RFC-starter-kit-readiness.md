# Starter kit readiness for F-00

* **Author:** Dragan Stankovski
* **Date:** 2026-12-12
* **Status:** RFC for team feedback. Not an approved backlog-item design.

> **How to read this.** The Analysis section records what six independent reviewers found on 2026-12-12, before any fixes. Some findings were corrected later the same day. For example, `/egm:egm-lite` does exist in EGM plugin 0.2.0, and EGM reviewers do not load CLAUDE.md. The section *Key Decisions & Staging for Next Steps* records what was resolved, the options rejected, and what is still open.

## Overview

The HumanAGI Fleet repository is a starter kit: `CLAUDE.md`, `README.md` and `docs/` (architecture document, 24 ADRs, phase 1 backlog F-00 to F-30, design system, screens, inputs checklist). It is meant to let Claude Code with the EGM plugin build phase 1 one backlog item at a time, working only from documents in the repo, without inventing architecture or sample data.

This brief asks whether the kit is ready for Claude Code to start F-00, the repository scaffolding, and what must change first. Six independent reviewers read the files with no knowledge of this conversation: design, codebase details, zoom-out, comprehension, implementation readiness and structure.

**Verdict:** F-00 cannot start cleanly yet, but each blocker is a small documentation fix. The bigger problems come after F-00:

- The backlog cannot run in order, because several items depend on later ones.
- Several security decisions are still open.
- `CLAUDE.md` copies most of the architecture document, and the copies have already drifted apart.

## Analysis

### What already holds

- **ADRs:** ADR-0001 to ADR-0024 all exist, follow the template, have a status and match decisions D-01 to D-24. The ADR index is complete.
- **Contracts:** `CLAUDE.md` matches the architecture document on the NFR numbers, the roles table, mission/POI/alarm states, Envelope field numbers and Chunk fields.
- **Design system:** `CLAUDE.md` §20.3 matches `docs/design-system/tokens.css` exactly. The 16 component files match §20.6 one to one.

### Blockers for F-00

1. **The "Lite" workflow points at a command that does not exist.**
   - `CLAUDE.md` §5.1 step 3 and `docs/backlog.md` send Lite items to `/egm:egm-lite`.
   - The installed EGM plugin (0.1.0) has no such skill. It has only brainstorm, draft, review, resolve, review-loop, drift-report and bootstrap. This was checked.
   - F-00, F-05, F-09, F-21 and F-30 are marked Lite, so none of them has a defined process.
2. **Lite contradicts the Definition of Done.**
   - The backlog's Definition of Done requires "Approved EGM design in `docs/designs/` matches the code" for every item.
   - `CLAUDE.md` §5.1 saves a design file only for Full items.
3. **The README lists files that are not there.**
   - `.claude/settings.json` and `.env.example` are listed but missing.
   - The README puts `.env.example` at the root, while `CLAUDE.md` §4 puts it in `deploy/compose/`.
   - There is no `.gitignore`, and `.DS_Store` files are already in the tree.
   - Without `.claude/settings.json`, the permission policy the README describes (secrets denied, pushes ask) is not in force.
4. **F-00 depends on infrastructure choices that no document makes.**
   - No document names:
     - the Git host, CI system or default branch
     - the container registry
     - the image tags for PostgreSQL + TimescaleDB + PostGIS (the stock TimescaleDB image may lack PostGIS), Keycloak, RustFS 1.0.x and Nginx
     - the pnpm version
     - dev TLS certificates
     - the Keycloak dev realm
     - the database migration tool
   - The folder is not yet a git repository, yet `buf breaking --against '.git#branch=main'` assumes one.
   - `CLAUDE.md` §4 says the layout changes "only through an ADR" and that tooling is confirmed "in the first ADR you write". No such ADR exists.
5. **F-00's acceptance criteria cannot pass as written.**
   - "Run green on an empty skeleton" fails for several reasons:
     - Vitest fails when there are no test files.
     - pytest exits with code 5 when it collects nothing.
     - `buf lint` with no `.proto` files probably errors (not verified).
     - `buf breaking` has no `main` branch to compare against.
   - `pnpm dev` is a long-running process, so "green" has no pass/fail meaning for it.

### Decisions needed before later items (not before F-00)

- **Keycloak realm model (F-03, F-04):** one shared realm or one realm per tenant. ADR-0013 leaves this open, yet row-level security reads the tenant from the login token's claim, which depends on the answer.
- **Robot certificates and signing keys (F-06, F-07, F-15, F-18):**
  - Nothing decides who issues robot client certificates, where map-bundle and mission-package signing keys live, or where encryption keys for stored customer secrets are kept.
  - It also has to work air-gapped.
  - F-06's simulated robot needs mTLS before F-07 issues certificates.
- **Outbound network access (F-04, F-22, F-26):**
  - Rule 14 says only the `exporter` container reaches the internet.
  - Phase 1 still needs alarm emails (SMTP) and Keycloak federation with Entra ID or LDAP.
  - The rule and the features conflict, and F-26's network test would fail.
- **Protobuf versus the existing Edge Comms Agent (F-06):**
  - `CLAUDE.md` fixes Envelope field numbers, but also says the existing agent's messages must not be reinvented. Those messages (inputs 1–3) have not arrived.
  - The Envelope has no field for map bundles, mission packages or temporary closures.
  - Most body messages (`Hello`, `StateSnapshot`, `Pose`, `Command`, …) are not defined anywhere.
- **Audit log (F-05)** is marked Lite but needs real design:
  - Is the hash chain per tenant or global?
  - How are concurrent writes ordered?
  - Is append-only enforced by grants or by triggers?
  - Where do super admin events go?
- **Robot images and branding (F-01, F-10):**
  - `docs/inputs/README.md` says an item that needs a missing input "stays blocked", and lists F-01 against inputs 10 (branding) and 11 (robot images, permission pending).
  - The README says to do F-01 straight after F-00.
  - `robot-images.md` and `RobotCard.md` refer to image files and an `assets/Robots/` folder that do not exist.

### Backlog order and EGM modes

- **Forward dependencies.**
  - The backlog's intro says each item names what it depends on, but no item does.
  - Concrete inversions:
    - F-02 hides menu items by role before F-03 and F-04 exist.
    - F-04 writes to the audit log before F-05.
    - F-06 uses mTLS before F-07 issues certificates.
    - F-08 measures "≤ 5 s in the console" before F-09 and F-10.
    - F-10 shows missions, captures and alarms built in F-12, F-18 and F-22.
    - F-12 writes Captures that belong to MissionRun and POI, built in F-15 to F-18.
    - F-14 draws routes, POIs and zones built in F-15 and F-17.
- **The riskiest work comes late.**
  - M0 spends two Full design cycles on UI (F-01, F-02) before tenancy, the robot link or upload are proved.
  - The RustFS pilot (F-30) is last, although ADR-0012 accepts RustFS only "conditional on pilot".
- **EGM modes do not match the risk.**
  - Too light: F-05 (audit), F-21 (external Worker API: outside authentication, leases, signed links) and possibly F-09 (live events, which must later be swappable for MQTT).
  - Too heavy: F-01, where tokens, CSS, component guidelines and screen HTML already exist, so the work is mostly porting.
  - Several Full items name no ADR, although `CLAUDE.md` §5.1 tells the designer to "base the design on … ADRs the item names".
- **Inputs per item are incomplete.**
  - The backlog flags missing inputs only on F-06, F-11 and F-13. The inputs checklist maps them to many more items.
  - The README says inputs 1–2 are needed before F-06. The checklist also lists input 3.
- **No home for the edge agent.**
  - `CLAUDE.md` §4 lays out `edge/agent/` and `edge/drivers/`, but no backlog item builds them. F-06 builds only a simulator.
  - F-19 still says "Edge agent applies the deviation policy".
- **Uncovered work.**
  - The users, roles and sites admin UI (UC-17, also an undesigned screen).
  - The "attach sensor platform" flow.
  - Email setup.
  - Face blurring.
  - Telemetry trail storage.
  - Licence enforcement (needed by F-07, delivered in F-28).
  - The Inspections and Alarms list pages.

### CLAUDE.md size, duplication and source of truth

- **Size.**
  - `CLAUDE.md` is about 800 lines and about 15,000 tokens, loaded in every session and by every EGM reviewer.
  - §6–§19 restate the architecture document. §20 restates the design-system README. §20.3 copies `tokens.css`.
- **The copies already disagree:**
  - architecture document date (CLAUDE.md says Dec 2026; the document says November 2026 but contains D-24, dated 12 Dec)
  - `api` module list
  - `loki` in phase 2 monitoring
  - Helm phase
  - parent of `ExportDelivery`
  - a missing Data API endpoint
  - route-line and icon-stroke widths
  - open questions
  - `RobotModel`, which exists only in `CLAUDE.md` and is marked as inferred, although F-07 "implements" it
- **The source-of-truth rules pull in three directions:**
  - "the design document wins"
  - the in-repo `architecture-design.md` is the source of truth
  - the claude.ai artifacts are "the originals"
- **Two further gaps:**
  - `CLAUDE.md` §5.3 says "read its section below", which points back into `CLAUDE.md`.
  - There is no precedence order for UI material: tokens, component docs, design-system README, screen HTML, PNGs.

### Design-system files contradict the rules

- `components.css` line 1 imports IBM Plex from Google Fonts. That breaks the self-hosted Roboto rule for air-gapped installs. This was checked.
- `tokens.json` is out of date:
  - It still names IBM Plex.
  - It calls the light theme "reports, office".
  - It has a different light shadow.
  - It lacks two layout tokens.

### Smaller points

- **Fixtures:** the ban on invented sample data has no exceptions. Yet tenancy, identity, protocol and upload tests need synthetic fixtures, and the run manifest schema is never defined.
- **Untestable criteria:**
  - "SSO federation configurable" has no test identity provider in CI.
  - "Matches docs/screens" has no tolerance, and the screens show placeholder robots.
  - "Reference hardware" for the planner is undefined.
- **Runtime:** Node 22 LTS reaches end of life in April 2027; Node 24 is the active LTS.
- **Undefined terms:** EGM terms, milestone and ID schemes (M, F, UC, D) are never explained.
- **Citations:** backlog citations point to table captions instead of headings.
- **Dead links:** the screen HTML has 28 dead links.
- **Observability:** no correlation-ID propagation is planned across api → pg-boss → worker → robot-link.

## Goals vs. Non-Goals

* **In-Scope Goals:**
  * Make F-00 startable: define Lite, reconcile it with the Definition of Done, add or remove the missing files, add `.gitignore`, and write down the F-00 infrastructure choices (CI, branch, registry, image tags, Node/pnpm versions, dev TLS, dev realm, migration tool).
  * Rewrite F-00 acceptance criteria so they can pass: one smoke test per workspace, a health check for `pnpm dev`, and `buf` checks deferred or given a placeholder proto.
  * Make F-00 produce ADR-0025, "Monorepo layout and tooling".
  * Give every backlog item `Depends on:`, `Inputs:`, `Screens:` and ADR references, and fix or stub out forward dependencies.
  * Set a source-of-truth order for architecture and for UI material.
  * Decide what stays in `CLAUDE.md` and what moves to `docs/`.
  * Fix the design-system files: font import, `tokens.json`, image paths.
  * Record when each later decision is due (realm model, PKI, egress, proto precedence, audit chain design), so no backlog item is designed while they are open.
* **Out-of-Scope Non-Goals:**
  * Making the later decisions themselves in this brief (Keycloak realm model, PKI, egress, audit chain design). Each gets its own ADR before the item that needs it.
  * Writing any product code.
  * Changing phase 1 scope (both robot roles remain).
  * Splitting `CLAUDE.md` into per-package files. Revisit after F-00 creates the folders.

## Alternatives Weighed

* **Delete most of CLAUDE.md and rely only on `docs/`.** Rejected by reviewers: the 23 non-negotiable rules and the workflow must load automatically in every session, and files in `docs/` do not.
* **Keep CLAUDE.md as the full specification.** Rejected by reviewers: it duplicates the architecture document, has already drifted in about ten places, and costs about 15,000 tokens per session.
* **Pull docs into CLAUDE.md with `@` imports.** Rejected by reviewers for bulk content: imported files still load in every session, so the context cost is unchanged. Acceptable for the rules section only.
* **Split CLAUDE.md into per-package files now.** Deferred by reviewers until F-00 creates the package folders.
* **Make every backlog item Full.** Rejected by reviewers: it spends four review stages on items that are already fully specified (F-00, F-01, F-09).
* **Make F-00 Full.** Rejected by most reviewers: requiring ADR-0025 as an F-00 deliverable forces the same tooling decisions at lower cost. Two reviewers (implementation readiness, codebase details) found Full acceptable.
* **Merge F-08 (robot-link) and F-09 (live events).** Rejected by reviewers: it blurs the internal publisher interface that phase 2 MQTT must replace.
* **Move all tenancy work before F-01.** Rejected by reviewers: F-01 does not depend on tenancy, so only F-02 needs to move.
* **Phase 1 inspection only.** Rejected by reviewers: the architecture document says phase 1 covers both roles, and Meet & Greet is already a single late item (F-27).
* **Merge `docs/screens` into `docs/design-system`.** Rejected by reviewers: screens are references tied to backlog items, while the design system is reusable. Keep them separate and cross-link them.

## Key Decisions & Staging for Next Steps

**Resolved on 2026-12-12 (F-00 blockers):**

- **B1 Lite command:** `/egm:egm-lite` exists in EGM plugin 0.2.0, installed on 2026-12-12. The reviewers had read the older 0.1.0 copy. CLAUDE.md §5.1 and the backlog now describe its flow: critique, `checklist`, a Goldfish spec review (required for backlog items), approval, `exec`, then a Goldfish diff review.
- **B2 Lite vs Definition of Done:** decided by the author (option A). A Lite item saves its approved `egm_lite_checklist.md` as `docs/designs/<item-id>-<slug>.md`, and saves it again after the diff review if it changed. The Definition of Done is unchanged in substance.
  - Rejected by author: limiting the design-file rule to Full items. Under that rule, decisions in a Lite item too small for an ADR would leave the drift report nothing to check against.
- **B3 Missing files:**
  - `.gitignore` added.
  - The README now says `deploy/compose/.env.example` is created by F-00.
  - `.claude/settings.json` is still missing. Claude Code's auto mode blocked Claude from writing its own permission file, so the author must create it or remove the README row.
- **B4 Infrastructure choices:** F-00 now has a precondition: a Git repository on branch `main` with a first commit. It also lists six decisions Claude must put to the human before writing code: CI and Git host, registry and signing, pinned image tags, Node and pnpm versions, migration tool, and dev bootstrap scope. The answers are recorded in ADR-0025, a deliverable of F-00.
- **B5 Acceptance criteria:** rewritten so they can pass:
  - one smoke test per workspace
  - a 120 s health check for `pnpm dev`
  - a placeholder proto for `buf lint`
  - `buf breaking` deferred to F-06

**Resolved on 2026-12-12 (backlog dependencies, S1):**

- Every backlog item now has `Depends on:` and `Inputs:` lines.
- Option A was decided by the author: a small reorder plus stated stubs.
  - **Reorder:** F-05 (audit) now comes before F-04 (login), and F-09 (live events) before F-08 (robot-link). IDs are not renumbered.
  - **Stubs:**
    - F-02: role fixture and per-user settings in browser storage.
    - F-03: tenant-context helper for jobs, tested with a dummy job.
    - F-06: development CA for test certificates.
    - F-07: no licence limit on robot count.
    - F-10: empty states; Pause/Resume/Skip POI hidden until F-18.
    - F-12: minimal `mission_runs`/`pois` tables, extended only additively; pg-boss job rows written in the same transaction.
    - F-14: seed fixtures for the POI, zone and route layers.
  - Each later item that delivers the real part now has an acceptance criterion to replace its stub: F-04, F-07, F-12, F-15, F-17, F-18, F-20 and F-22.
- Rejected by author:
  - The risk-first walking skeleton (B), because of the larger rewrite and the weeks without a demoable console.
  - Stubs only (C), because it builds login without the audit log and the robot link without real certificates.
- Known risk accepted: F-12's minimal MissionRun/POI tables fix part of the schema before F-15 and F-18 design it. Later items may only add to them.

**Resolved on 2026-12-12 (EGM modes, S3):**

- **F-05 (audit log) → Full.** Its item text names the four hash-chain questions the design must answer in a new ADR.
- **F-21 (external Worker API) → Full.** It gains a scoped-token cross-tenant test, signed input links and idempotent result posts.
- **F-09 (live events) stays Lite.** It gains a criterion that an in-memory publisher passes the same tests, which proves the phase 2 broker can replace LISTEN/NOTIFY without changing callers (rule 19). Lite now includes a mandatory Goldfish spec review, which narrows the gap to Full.
- **F-01 (design system) stays Full**, decided by the author. The component APIs are a contract every later screen builds on. Its item now lists the decisions the design must make, and two prerequisites: removing the IBM Plex import and fixing `tokens.json`.
  - Rejected by author: F-01 as Lite. A checklist gives too little scrutiny to the component interfaces that later screens depend on.
- **Decision references:** 17 backlog items gained D-xx references. CLAUDE.md §5.1 now tells a design to propose a new ADR for any choice no named decision covers.

**Resolved on 2026-12-12 (design-system files, S6 and L6 paths):**

- **`components.css`:** the Google Fonts IBM Plex `@import` is removed. The file loads no fonts, and the console build self-hosts Roboto and Roboto Mono.
- **`tokens.json`:** regenerated from `tokens.css` as version 2, and marked as generated. The colour, spacing, radius and size values already matched; the generator checked them.
  - Fixed: the fonts (Roboto, Roboto Mono, self-hosted), the theme names (light is a complete theme, not "reports, office") and the light `shadow-overlay`.
  - Added: the missing `nav-width-collapsed` and `topbar-height`.
  - Kept: the usage notes. Regeneration was chosen over archiving so they survive.
- **Design-system README:** gains a file index and states that `tokens.css` wins over `tokens.json`. The "written for IBM Plex" wording is gone. CLAUDE.md's description of `docs/design-system/` matches.
- **Robot images:**
  - `robot-images.md` now says the files are not in the repo. They are input 11 and go to `docs/inputs/brand/robots/` once Unitree permits.
  - In the product, each image lives with its model in the robot-model catalogue (F-07).
  - RobotCard shows the neutral silhouette until then.
  - `RobotCard.md` no longer points to the nonexistent `assets/Robots/`.
- **F-01 prerequisites:** both are met, and the "Before design starts" note is removed from F-01.
- **Not changed:** the design-system README and CLAUDE.md still differ on the route-line width (2px vs 2–3px) and the icon stroke (1.75 vs 1.75–2). Both differences belong to the source-of-truth decision, so they are left for it.

**Resolved on 2026-12-12 (source of truth and CLAUDE.md, S4 and S5):**

- **Size.** The author chose option B: CLAUDE.md stays a full copy of the design document. Every rule is in context in every session.
  - Correction to the analysis above: EGM reviewers run with `omitClaudeMd: true`, so the context cost falls on ordinary sessions and helper agents, not on Goldfish reviews.
  - Rejected by author: slimming to about 250 lines (A), because a rule that lives only in a referenced document can be missed when Claude skips the read.
  - Rejected by author: cutting only the duplicate sections (C), because it halves the drift problem without removing it.
- **Source-of-truth order**, now at the top of CLAUDE.md:
  1. The design document and the ADRs.
  2. CLAUDE.md, for everything the design document does not cover.
  3. For UI: `tokens.css` → `components/*.md` → design-system README → screen HTML → PNGs. Screens are illustrations only.
  - CLAUDE.md now says that overlapping content must change in both files in the same PR.
  - A fix made only in a `docs/` copy is lost at the next re-export from claude.ai, so every fix must also go into the original.
- **Drift fixed in the design document** (`docs/architecture/architecture-design.md`):
  - Date set to December 2026.
  - `api` row: Data API, routes and integrations added.
  - `keycloak` row: MFA for admins and OAuth client credentials added.
  - `exporter` now formatted as a container name.
  - `loki` added to the phase 2 monitoring stack.
  - Table 10 renamed to "Edge agent modules".
  - RobotModel added to Table 19.
  - Envelope `oneof` listed in field-number order.
  - Open questions: pilot targets, MQTT broker, Unitree permission, RobotModel fields and the SeaweedFS fallback added.
  - **These edits must also be made in the claude.ai original**, or the next re-export undoes them.
- **Drift fixed in CLAUDE.md:**
  - ExportDelivery now belongs to ExportProfile.
  - The `GET /data/v1/captures/{id}/file` example is added.
  - Helm reads "phase 3, can move to phase 2".
  - Icon stroke is 1.75 and the route line is 2px, matching the component guidelines that outrank it.
  - The RobotModel note now points to input 4.
  - §5.3 points to the design document instead of to itself.
- **Drift check.**
  - CLAUDE.md §5.1 step 7 now also checks CLAUDE.md against the design document and the design system after each milestone.
  - F-00 gains a CI criterion. A script must fail on any difference in the duplicated tables: decision log and ADR index, NFRs, roles, Envelope fields, container names, entity names, §20.3 tokens vs `tokens.css`, and `tokens.json` vs `tokens.css`.
  - Prose differences still need a person or Claude to read them.

**Resolved on 2026-12-12 (security ADRs; all written as Proposed and indexed in `docs/adr/README.md`):**

- **ADR-0026: Keycloak realm (option A).** One shared realm; each tenant is a Keycloak Organization (Keycloak 26 or later).
  - Each request: token → organization → `tenant_id` → `RoleGrant` check → `SET LOCAL` for row-level security.
  - Realm-wide policies are shared by all tenants. A tenant that needs different policies is offered a dedicated stack.
  - Rejected by author: realm per tenant (B), because it doesn't scale and conflicts with integrators; tenant-unaware realm (C), because it weakens defence in depth.
- **ADR-0027: robot CA and keys (option A).**
  - Per-install keys: an offline root CA, an intermediate CA readable only by `api`, a separate Ed25519 signing key and a separate master key, each with the fewest possible readers.
  - Robot certificates last one year.
  - Revocation uses a database table with a ≤ 60 s cache, and `robot-link` closes the revoked robot's stream.
  - Keys are backed up encrypted with an operator passphrase.
  - **Added by Claude, not chosen by the author:** a robot gets and renews its certificate through an HTTPS enrollment endpoint on `api`, using a one-time token and a CSR, so the private key never leaves the robot. To confirm in F-07.
  - Rejected by author: short-lived certificates (B), because robots offline longer than the lifetime would be stranded; hardware/KMS keys (C), not for phase 1 but kept as a later profile.
- **ADR-0028: outbound access (option A).** A per-container allow-list: only `exporter` and `keycloak` reach outside, each only to configured hosts. Enforced by internal-only Docker networks plus host `DOCKER-USER` rules.
  - Application emails are `exporter` jobs.
  - **Rule 14 in CLAUDE.md, Table 4 and Table 7 in the design document were updated to match**, ahead of the ADR's acceptance.
  - Rejected by author: an egress container (B), because of the extra container and the proxy-compatibility risk; exporter-only (C), because it rules out Entra OIDC.
- **ADR-0029: protobuf precedence (option A).** The Envelope wrapper, its field numbers and the services are fixed. Existing messages fill the body unchanged, missing fields are added with new numbers, and a message is replaced only with a recorded reason. Body fields 30–39 are reserved for the config path.
  - **Must be checked against inputs 1–3 before F-06 design.**
  - Rejected by author: existing proto wins (B), because it could copy protocol gaps into v1; clean break (C), because it discards working definitions.
- **Audit hash chain:** decided inside F-05's Full design, which now names its four questions.
- **Backlog and CLAUDE.md links:**
  - F-03, F-04, F-06, F-07, F-15, F-18, F-22, F-26, F-29 and F-00 now reference the new ADRs.
  - CLAUDE.md §5.2 states the protobuf precedence rule.
  - The F-00 drift check skips Proposed ADRs until they are accepted.

**Resolved on 2026-12-12 (ADR acceptance and remaining should-fix items):**

- **ADRs accepted.** ADR-0026 to ADR-0029 are Accepted. ADR-0029 is accepted on condition that it is checked against inputs 1–3 before F-06.
  - D-26 to D-29 are added to the design document's decision log and CLAUDE.md §17. D-25 is reserved for F-00.
  - Cross-references were added to ADR-0003, ADR-0013 and ADR-0021. Their decisions are unchanged.
- **Fixture policy (CLAUDE.md §5.2).**
  - Synthetic, labelled fixtures are allowed for identity, tenancy, certificates, protocol, upload payloads and UI seed data.
  - Real inputs are required for robot specs, maps, sensor captures, descriptors and thresholds.
  - As a result, inputs 4, 6, 10 and 11 no longer block F-07, F-12, F-01 and F-10.
  - Input 12 (GPU sample model) added. The inputs folder root is now stated.
- **Coverage.**
  - F-31 (users, roles and sites admin, UC-17) added after F-04.
  - UC-18 and UC-22 are now cited.
  - New criteria for telemetry trail storage, the alarms and inspections list pages, face blurring in exports, and the run manifest JSON Schema.
- **Testability.**
  - LDAP is tested in CI; Entra ID is checked manually.
  - Screen matching is a human review recorded in the PR.
  - The LAN profile and the planner's reference hardware are defined in their designs.
- **Observability.** F-00 adds JSON logs and correlation IDs; F-20 shows queue depth.
- **Small fixes.** The screen HTML's dead links are documented, and EGM terms and ID schemes are in the glossary.
  - Skipped by Claude as low value: anchor links for backlog citations. The author can reinstate it.
- **Edge agent (option A, decided by the author).** A separate edge track in this repo:
  - F-32: import the existing code and build it.
  - F-33: link client and enrollment.
  - F-34: upload queue.
  - F-35: Unitree SDK2 adapter.
  - F-36: mission executor and deviation policy.
  - F-37: sensor runtime, drivers and on-robot analysis.
  - F-38: config and update client.
  - The track runs in parallel with the platform milestones and is released separately.
  - F-19 is now scoped to the contract and the simulator.
  - Input 13 (test hardware) added. F-35 to F-38 cannot be `done` without hardware-in-the-loop tests.
  - Rejected by author: simulator only, with the agent in its own repository (B), because nobody would own real-robot behaviour; agent work paired into platform items (C), because hardware availability would stall the main backlog.

**Still open (as of 2026-12-12):**

Every item in the original open list above has been resolved or turned into a backlog item. The original list was:

- Lite definition
- `.claude/settings.json` and `.env.example`
- source of truth
- CLAUDE.md size
- backlog order
- EGM modes
- fixture policy
- placeholder images
- edge agent
- the four security ADRs
- the mechanical fixes

What remains:

- **Asked during F-00, not before.** F-00 lists six decisions Claude must put to the human, with the answers recorded in ADR-0025:
  1. Git host and CI system
  2. registry and image signing
  3. pinned image tags (Keycloak 26 or later, per ADR-0026)
  4. Node and pnpm versions
  5. migration tool
  6. dev bootstrap scope
- **Human tasks:**
  1. `git init -b main` and a first commit.
  2. Copy all design-document edits made on 2026-12-12 into the claude.ai original, so a re-export does not undo them.
  3. Supply inputs 1–3 and say whether robots in the field run the existing agent. Both are needed before F-06; the inputs also trigger the ADR-0029 check.
  4. Supply the remaining inputs as their backlog items approach, including input 13 (test hardware) for the edge track.
- **Decided inside item designs:**
  - the audit hash chain (F-05)
  - component APIs, font source and contrast tool (F-01)
  - the LAN profile and bundle budget (F-02)
  - planner reference hardware (F-16)
  - which service holds the signing key (F-15, F-18)
