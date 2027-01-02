# F-12 Upload and integrity chain

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-21; built in five phases, a manual check and a drift report, deviations in "Build notes"). Approved (2026-12-19), after the brainstorm, the draft and `/egm:egm-review` Stages 5–9 (Stages 7 and 9 re-audited; review decisions RD1–RD11)
*   **Date:** 2026-12-19
*   **Backlog item:** F-12 (Full), [`docs/backlog.md`](../backlog.md)
*   **Implements:**
    *   the "Inspection missions, upload and data integrity" section of the [architecture document](../architecture/architecture-design.md);
    *   NFR-07 (no silent data loss);
    *   decisions:
        *   D-02: one host per install in phase 1 (shapes the storage and capacity limits);
        *   D-05: chunked gRPC upload, SHA-256 and an acknowledgement per chunk, run checksum;
        *   D-10: pg-boss job queue (amended by ADR-0046);
        *   D-12: object storage through the S3 API only;
        *   D-14: tenant on every record, row-level security;
        *   D-27: robot certificates, revocation within 60 s;
        *   D-30: TLS 1.3 on every internal hop;
        *   D-37: database roles and the tenant entry point.
*   **ADRs written, amended, noted or relied on:**
    *   written: ADR-0046 (new, this PR), "ready-for-analysis rows instead of analysis jobs in F-12"; it amends [ADR-0010](../adr/0010-job-queue-pg-boss.md);
    *   amended directly: [ADR-0005](../adr/0005-chunked-upload-integrity-chain.md) (full read-back; the manifest is a file sent first, append-only; the run checksum);
    *   noted: [ADR-0045](../adr/0045-robot-link-database-outage.md) (`ingest` fails closed), [ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md) (additive reject reasons and the manifest schema before the freeze), [ADR-0037](../adr/0037-database-roles-and-tenant-context.md) (the `ingest` roles, policies and definer functions), [ADR-0044](../adr/0044-shared-database-package.md) (`ingest`'s named exempt writes), [ADR-0030](../adr/0030-tls-on-internal-hops.md) (Nginx becomes an object-storage client), [ADR-0042](../adr/0042-robot-hostname-and-pinned-enrollment.md) (port 8444), [ADR-0043](../adr/0043-robot-identity-package.md) (the certificate cache moves into the package);
    *   relied on: [ADR-0012](../adr/0012-object-storage-rustfs.md).
*   **Inputs:** input 6 (sample captures) is partly received: visual images from one robot camera at one site (model unconfirmed); two are committed as fixtures. Thermal, acoustic and ultrasonic samples are still missing; they do not block this item.
*   **Predecessor:** the F-12 brainstorm brief, published with this design as [`RFC-F-12-upload-integrity.md`](RFC-F-12-upload-integrity.md) (seven Goldfish lenses; questions Q1–Q15 decided by the author or given a default). "Brief Qn" below refers to it.
*   **Review history:** `/egm:egm-review` round 1: Stage 5 (zoom-out, inventive catalyst), Stage 6 (comprehension), Stage 7 (design, structure, style; 2 blockers). All findings were resolved on 2026-12-19 (accepted as proposed), including six author decisions (RD1–RD6). Stage 7 round 2 (re-audit; 0 blockers, 19 major) was resolved the same way, with two more author decisions (RD7–RD8). Stage 8 (intermediate zoom-out; 3 major) and Stage 9 (implementation readiness; 7 blockers in the plan) were resolved together, with two more (RD9–RD10); the plan was rewritten. A Stage 9 re-audit (6 blockers in the rewritten plan) was resolved the same way, with one more decision (RD11).

**Review decisions** (`RDn`; not to be confused with the architecture decisions `D-nn`):

| ID | Decision | Where |
| --- | --- | --- |
| RD1 | No lease and no `FILE_BUSY`; a stream token lets the newest stream for a file take over | §4.1 |
| RD2 | The run's sensor kit is bound at its first manifest; a later kit change sets `kit_changed`; a manifest is still accepted or refused whole | §2, §3 |
| RD3 | One shared object-store key in F-12, an accepted risk; per-service keys after F-30 and F-29 | §9, Risks |
| RD4 | One copy after VERIFIED, an accepted risk; F-34 keeps robot copies 72 h; F-30 tests durability | Risks |
| RD5 | A retired robot's open runs become `abandoned`; closing runs by hand → F-18; quotas and retention → F-44 | §5, Risks |
| RD6 | Keep the real `luxonis.oak-camera` descriptor change (1.1 reaches kits assigned under 1.0) | §3 |
| RD7 | Any chunk of a verified file is answered VERIFIED; a differing hash is only logged | §4.4 |
| RD8 | `metadata` at most 2 KiB per entry; at most 1,000 file entries per run (amended by RD10) | §2, §4.6 |
| RD9 | F-11's compatibility rule is amended: a minor version may mark an element it adds as unconfirmed (so the 1.1 `image` output can be) | §3, plan P1 |
| RD10 | The 1,000-entry run limit is the one primary limit, refused with `TOO_LARGE`; what a robot does at the limit is F-34's; F-18, F-25 and F-26 get notes | §2, §4.6, §15 |
| RD11 | The author's `.gitignore` line `samples*` becomes `/samples*`, so committed fixtures under `docs/inputs/sensors/*/samples/` aren't ignored | plan P1 |

Related designs: [F-01 design system](F-01-design-system.md), [F-07 robot registration](F-07-robot-registration.md), [F-08 robot-link](F-08-robot-link.md), [F-10 fleet dashboard](F-10-fleet-dashboard.md), [F-11 sensor registry](F-11-sensor-registry.md), [F-41 robot shim](F-41-robot-shim.md).

--------------------------------------------------------------------------------

## Terms

| Term | Meaning in this design |
| --- | --- |
| Run | One inspection run as the robot reports it, identified by (tenant, robot, the robot's `run_id`, a UUID). Created by its first manifest. |
| Manifest | A JSON file the robot uploads on `Ingest.Upload` under the reserved `file_id` prefix `manifest.`. It lists the run's entries. Each new manifest for a run contains every entry already accepted, unchanged, and may add more. |
| Entry | One line of a manifest: a **file entry** (a capture file with size and SHA-256, POI, task, sensor slot and output, time, pose), identified by its `file_id`; a **`lost`** entry, identified by the `file_id` it names; or a **`skipped`** entry, identified by its `skip_id`. `lost` and `skipped` entries carry a reason. |
| Final manifest | A manifest with `final: true`. After it, a manifest that adds or changes anything is refused; an identical one, or an older subset arriving late, is answered VERIFIED and changes nothing. |
| Staging object | One stored chunk of a file still being uploaded, kept until the file is assembled. |
| RECEIVED | The chunk's staging object is written and its row committed. |
| VERIFIED | The file is assembled, read back with a matching SHA-256, and committed. The robot may now delete its copy. |
| Refused | A chunk, file or manifest answered REJECTED with a reject reason (§4.6). The robot keeps it. Streams closed at connection or later (gRPC `UNAVAILABLE` for an outage, `UNAUTHENTICATED` for a certificate that isn't current, `ABORTED` when superseded) are **closed**, not refused, and aren't counted as refusals. |
| Run data status | `awaiting_files` → `all_accounted_for`, or → `abandoned` when the robot is retired. Both ends are terminal. Mission status (dispatched, running…) belongs to F-18 and is a different field. |
| Ready for analysis | An `analysis_ready` row written with a verified capture; F-20 turns it into analysis jobs (ADR-0046). |
| Stream token | `upload_files.stream_id`: the ID of the newest stream for a file. Only the stream holding it can write chunks or commit the file. |
| Sensor kit, assignment, attachment | From F-11. A **sensor kit** (sensor platform unit) is a set of sensor units on a mount. The super admin **assigns** a kit to a tenant; the assignment stores a **snapshot** of the kit: its **slots** (named positions, e.g. `thermal`), and for each slot the sensor type's ID and major version. A tenant admin **attaches** an assigned kit to one robot for a period. **F-11's guarantee:** captures are keyed by `(assignment_id, slot)`, so when a kit moves to another tenant, the captures made under the earlier assignment stay with the earlier tenant. |
| Descriptor, output, data kind | From F-11. A sensor type's **descriptor** is versioned `MAJOR.MINOR`; the platform reads the **highest stored minor** of a major. It lists **outputs** (e.g. `image`), each with a **data kind** (`image`, `thermal_image`, `file`…), a viewer and an optional `format` (e.g. `jpeg`). Values not yet confirmed by the inputs are listed under `unconfirmed`. |
| `robot-link` | The existing service (F-08) that holds each robot's command and status stream. F-12 reuses its certificate checks and database patterns. |
| The shim | F-41's robot-side translator that lets today's robot agent reach the new platform for status and commands. It doesn't carry uploads. |
| Rules | CLAUDE.md §2, cited by number: **6** a robot never drops a POI without recording a skip and its reason; **9** no silent data loss, robots delete local data only after a "verified" acknowledgement; **10** object storage only through the S3 API, browsers and robots only get short-lived signed links; **11** analysis work and its source data are written in the same transaction (reworded by ADR-0046); **14** outbound access only by allow-list, data ports never published; **20** uploads stay on `Ingest.Upload`. |

Sizes are binary: 1 MiB = 1,048,576 bytes. Strings shown to people use MB.

## Overview

When a robot inspects a site, it captures images, thermal frames and sound at each point of interest (POI). Those files are the product: every alarm, report and export later in the backlog starts from them. F-12 is the path by which they reach the platform, and the rule that a robot deletes a file only after the platform holds a verified copy.

A robot sends each file over `Ingest.Upload` in chunks of up to 1 MiB, each with its SHA-256. The new `ingest` service stores each chunk durably before acknowledging it, assembles the file when the last chunk arrives, reads the stored file back to prove its SHA-256, records it in PostgreSQL, and only then answers VERIFIED. Only after VERIFIED may the robot delete its own copy (rule 9).

Before it sends any file, the robot sends a **run manifest**: a small JSON file listing what it captured (run, POI, task, sensor slot, time, pose) and every file with its size and SHA-256. The first manifest of a run creates the run on the platform and binds it to the sensor kit attached to the robot at that moment. Later manifests may only add entries. `ingest` refuses any file the manifests don't list, any file whose SHA-256 differs from its entry, and any capture whose sensor slot isn't on the run's kit; the robot keeps what was refused and acts on the reason (§4.6).

Each verified capture is recorded as "ready for analysis" in the same transaction. Analysis itself starts in F-20, which turns these rows into jobs. On the robot page, an operator sees the latest verified captures (with the picture, for visual captures), how much is still owed, and anything the platform refused.

In F-12 only simulated robots upload. Today's robots keep the legacy platform until the robot-side upload queue (F-34) reaches them; their cutover (F-42) waits for it.

## The Problem

The platform has no way to receive robot data today:

*   `services/ingest/src/index.ts` is an 8-line skeleton. There is no S3 client anywhere in the repository, no upload code in `packages/robot-sim`, and no tables for runs, captures or chunks.
*   The contract exists (`packages/proto/humanagi/robot/v1/ingest.proto`, F-06) but leaves out what a working chain needs: how the manifest travels, what RECEIVED promises, and what happens to a file whose manifest hasn't arrived.

Failure modes this design must prevent:

*   **Silent loss.** A robot deletes a file once it hears VERIFIED. If VERIFIED is sent before the bytes are provably stored, or for the wrong file, the only copy is gone. Every later feature (analysis, alarms, reports, exports) inherits the gap.
*   **Lost chunks after a restart.** A robot resumes from the last chunk the platform acknowledged. If an acknowledged chunk lived only in `ingest`'s memory, a restart leaves a hole the robot will never fill.
*   **Data that belongs to no one.** A file with no POI, task or sensor can't be analysed or shown, and can't be kept with the right tenant when its sensor kit moves between tenants, as F-11 requires.
*   **Files nothing claims.** Files accepted without a manifest entry can fill the single host every tenant shares (D-02).

The legacy path doesn't solve this either. Today's agent uploads 5 MiB chunks with a plain success flag, no run manifest and no read-back, and keeps uploaded files for 7 days. F-12 replaces it for the new platform; F-34 brings real robots onto it.

## Goals

1.  **No silent loss (NFR-07, rule 9).** VERIFIED is sent only after the file's bytes are stored, read back with a matching SHA-256, and committed in PostgreSQL. Acceptance: a test kills `ingest` after each step and shows the robot never deletes a file the platform doesn't hold. (§4.3–§4.5; `services/api/test/ingest/upload.ingest.test.ts`.)
2.  **Durable resume.** RECEIVED means the chunk is in object storage and its row is committed. An upload interrupted at any chunk resumes after a robot reconnect or an `ingest` restart and completes with the same SHA-256. (§4.2, §4.3; CUJ 2, `services/api/test/ingest/upload.ingest.test.ts`.)
3.  **Every stored data file belongs to a run and a sensor.** No data file is stored unless an accepted manifest lists it, and its sensor resolves on the run's sensor kit. (§3, §4.1; `services/api/test/db/uploads.int.test.ts`.)
4.  **Append-only runs with a stable end.** A run's manifests only grow; a run reaches `all_accounted_for` (final manifest received, every file verified, every other entry `lost` or `skipped` with a reason) or `abandoned`, and never leaves it, so later features (exports, webhooks, reports) have a stable trigger. (§2, §5; CUJ 5, `services/api/test/db/uploads.int.test.ts`.)
5.  **Captures are ready for analysis as they arrive.** Each verified capture gets an `analysis_ready` row, with its correlation ID, in the same transaction; the row carries what F-20 needs to create its jobs exactly once (ADR-0046). (§4.3, §13; `services/api/test/db/uploads.int.test.ts`.)
6.  **Refusals are visible, not silent.** Every refused file or manifest is answered with a reject reason, and the robot's next step for each reason is specified; refusals are logged, counted and shown on the robot page. (§4.6; CUJ 3a, 3b; `services/api/test/ingest/upload.ingest.test.ts`.)
7.  **Only robots with a current certificate upload.** A stream is accepted only for a robot whose certificate is current, and closed within 60 s when it stops being current. During a database outage, `ingest` closes streams instead of accepting what it can't make durable. (§7; CUJ 4, `services/api/test/ingest/certs.ingest.test.ts`.)
8.  **Operators see what arrived.** The robot page shows the latest verified captures (the image for visual captures, fetched through a short-lived signed link), the files and bytes still owed, and the refused count. (§10; `apps/console/e2e/fleet/captures.spec.ts`.)
9.  **Every object-storage and database hop is TLS 1.3.** `ingest` → PostgreSQL (`verify-full`; `check-isolation.sh` checks `pg_stat_ssl`); `ingest` → object storage (TLS 1.3 minimum; a negative test against a TLS 1.2-only server); Nginx → object storage for `/files/` (TLS 1.3 only; `check-isolation.sh` checks the running configuration). `api` signs links only (§9). (§9, §12; `deploy/compose/scripts/check-isolation.sh`, `services/ingest/src/storage.test.ts`, `apps/console/e2e/image/headers.spec.ts`, `apps/console/e2e/fleet/files.spec.ts`.)

## Non-Goals

*   **Uploads from today's robots.** No shim upload bridge. Real robots stay on the legacy platform; F-42's cutover waits for F-34 (the robot-side upload queue), which also inherits F-11's forward notes on legacy sensor types and the thermal sidecar.
*   **Analysis jobs, analysers, measurements, thresholds and alarms.** F-20 and F-22. F-12 does not install pg-boss.
*   **Dispatch, POIs, routes, tasks and mission status.** F-15 to F-18. POI and task references stay as the robot sent them. F-12 creates no `pois` table.
*   **Thermal and acoustic viewers.** They wait for real samples (input 6). Until then those captures show as verified files with a download.
*   **A robot-reported upload backlog.** The `StateSnapshot` field belongs to F-34; F-12 shows the platform's own figure only.
*   **Map uploads.** F-13 decides how map files arrive through `ingest`.
*   **Exports of captures to customer storage.** F-26 (push export); F-25 (Data API and webhooks).
*   **A screen to review refused uploads, or alarms about them.** Refusals are a robot-side problem; the platform reports them.
*   **Closing a run by hand, storage quotas and retention.** Operator "close run" → F-18; per-tenant quotas and retention (NFR-06) → a new backlog item proposed in this design's PR (RD5).
*   **A customer's own S3.** F-12 supports the bundled object store only (RD3).

## Open Questions

*   **The camera behind the sample images.** The visual samples come from a robot camera at one site; whether it is the Luxonis OAK-D (through `vision_stack`) or the robot's built-in camera is unconfirmed. The simulator pairs them with the `luxonis.oak-camera` descriptor as a stated assumption. F-12's behaviour doesn't depend on the answer; if it is wrong, the fixtures move to a new descriptor (Risks).
*   **The robot's raw capture formats and sizes.** The samples were resized and stripped of metadata before delivery (input 6). Size limits and image fields must not be built around them.

## Critical User Journeys (CUJs)

### CUJ 1: A run uploads while the robot inspects

*   **Given**: a simulated robot with a current certificate, a sensor kit attached, and a connection to `ingest`.
*   **When**: after POI 1 it uploads a manifest listing one image, then the image; after POI 2 a manifest listing four entries, then three files; at the end a final manifest and the last files.
*   **Then**: each file is answered VERIFIED and the robot deletes it; each verified capture has an `analysis_ready` row; the robot page shows the latest images within 5 s of VERIFIED; after the last file the run is `all_accounted_for`.

### CUJ 2: An upload survives a restart

*   **Given**: a robot halfway through a 20 MiB file.
*   **When**: `ingest` is killed and restarted, or the robot loses its link.
*   **Then**: the robot opens a new stream and resumes after the highest chunk it was told was RECEIVED. The new stream takes the file's stream token. Chunks it re-sends that were already stored are answered RECEIVED again; a chunk beyond what was stored is answered `OUT_OF_ORDER` with the index to resume from. If the crash came after the last chunk was stored, re-sending the last chunk re-runs assembly. The file is VERIFIED with the right SHA-256, and no acknowledged chunk is lost.

### CUJ 3a: A capture from a slot the kit doesn't have

*   **Given**: a robot whose run is bound to a kit with no `thermal` slot.
*   **When**: it uploads a manifest with a file entry for slot `thermal`.
*   **Then**: the manifest is refused with `SENSOR_NOT_ATTACHED`; the robot keeps it and retries with backoff; the robot page shows the refusal ("Sensor not on the run's kit"). It clears once the robot's configuration is fixed and an accepted manifest arrives for that run. For a run's first manifest, attaching the right kit is the fix.

### CUJ 3b: A file whose checksum doesn't match its manifest

*   **Given**: a robot whose manifest lists `img_0007` with one SHA-256, while the file on its disk has another.
*   **When**: it uploads the file.
*   **Then**: the last chunk is refused with `FILE_SHA256_CONFLICT`; the robot does not retry; it sends a manifest with a `lost` entry for `img_0007` and a reason ("changed on disk after listing"). The refusal clears when the run becomes terminal.

### CUJ 4: A robot's certificate is revoked mid-upload

*   **Given**: a robot uploading a large file.
*   **When**: a tenant admin revokes its certificate.
*   **Then**: the stream is closed with `UNAUTHENTICATED` within 60 s; the robot keeps the file; new streams with that certificate are closed at connection.

### CUJ 5: A run finishes with a capture that failed

*   **Given**: a robot whose thermal capture at POI 3 never produced a file, and whose image at POI 5 was corrupted on its disk after being listed.
*   **When**: its final manifest has a `skipped` entry for POI 3 (with reason) and a `lost` entry naming the POI 5 file (with reason).
*   **Then**: the run reaches `all_accounted_for` once every other file is verified; the skip and the loss are recorded with their reasons (rule 6).

## Departures from the backlog

The F-12 entry in `docs/backlog.md` and its neighbours are amended in the same PR:

| Backlog says | This design | Why |
| --- | --- | --- |
| "creates minimal `mission_runs` and `pois` tables" | `mission_runs` only; no `pois` | POI references stay as text until F-15 designs POIs; a stub would fix their shape early (brief Q9). |
| "installs pg-boss and writes analysis job rows in the same transaction" | No pg-boss; an `analysis_ready` row per verified capture, in the same transaction | No inspection task or analyser exists before F-16/F-20, so no job can name its queue; F-20 relays the rows (ADR-0046, brief Q1). |
| "A test proves the correlation ID … reaches the analysis job payload" | The test proves it reaches the `analysis_ready` row; F-20's acceptance gains "…and the job payload". | Follows from the row above. |
| "`api`'s object-storage client (signed capture links) requires TLS 1.3" | `api` makes no object-storage connection; it signs links with credentials only. The criterion becomes "`api` opens no connection to object storage"; Nginx's `/files/` hop carries the TLS 1.3 requirement. | Stage 5 and 7 review: a signer has no hop to protect. |
| "From F-11: shim uploads carry the legacy `sensor_type`…; the thermal sidecar's range and temperatures are capture metadata, read by F-12" | Moves to F-34, with F-11's Risks line "F-12 records the serial from each capture's sidecar". F-12 stores an entry's `metadata` object as sent and doesn't interpret it. | F-12 takes uploads from simulated robots only; no thermal samples exist (brief decision 1, Q15). |
| F-42 depends on F-08, F-10, F-29, F-33, F-41 | F-42 also depends on F-34 | No robot is cut over before it can upload (brief Q13). |
| "`upload_chunks` and `captures` show what remains on a robot" | Kept for files in progress and listed captures; chunk rows are deleted when their file is verified; the robot-reported queue is F-34's `StateSnapshot` field | The platform can only know what a manifest listed (brief Q10). |
| (none) | A new backlog item, F-44 "Storage quotas and retention" (NFR-06), after F-30 | Manifest first removes unlisted storage, not storage abuse (RD5). |

Brief Q1 said ADR-0046 amends ADR-0010 and ADR-0005; review round 1 narrowed it: ADR-0046 amends ADR-0010, and ADR-0005 is amended directly (read-back, manifest transport, run checksum). Brief Q5 also changes: any chunk of an already verified file is answered VERIFIED at once, whatever hash it carries (RD7, §4.4).

## Departures from the architecture

Changed in the same PR, in `docs/architecture/architecture-design.md`, CLAUDE.md and the ADRs named (the drift check, CLAUDE.md §5.1 step 7):

| Passage | Today | Becomes |
| --- | --- | --- |
| CLAUDE.md §2 rule 11 (the architecture document has no rules list; its data lifecycle step 5 carries the same change) | "Analysis jobs and their source data are written in the same transaction." | "Analysis work and its source data are written in the same transaction: a job, or a ready-for-analysis row that becomes exactly one job per analyser (ADR-0046)." |
| Architecture "Data lifecycle" step 5; CLAUDE.md §11 | ingest "creates analysis jobs in the same transaction" | "…records each verified capture as ready for analysis in the same transaction; the job queue turns these into jobs (ADR-0046)." |
| CLAUDE.md §11 (upload paragraph) and the architecture's upload section | "files in **1 MB chunks**" | "files in chunks of up to 1 MiB" |
| CLAUDE.md §11 and the architecture's integrity chain | "`upload_chunks` and `captures` tables record every step so the console can show what is still on a robot" | "…`upload_chunks` rows exist while a file uploads and are deleted when it is verified; `captures` and the run's manifests show what a robot still owes" |
| CLAUDE.md §11 and the architecture's integrity chain | "a file already verified is answered `VERIFIED` without storing it again" | "any chunk of a file already verified is answered `VERIFIED` without storing it again (ADR-0005 amendment)" |
| CLAUDE.md §15 after the storage tree; the architecture's matching sentence | "Analysis jobs live in pg-boss tables and reference their capture or run." | "Analysis jobs live in pg-boss tables and reference their capture or run; until F-20 relays them (ADR-0046), a verified capture has an `analysis_ready` row." |
| CLAUDE.md §3 container table, `ingest` row; the architecture's container table | "…files to object storage, metadata to PostgreSQL, analysis jobs" | "…files to object storage, metadata to PostgreSQL, ready-for-analysis records" |
| CLAUDE.md §11 and the architecture's upload section | "run manifest checksum verified on completion"; manifest transport unstated | "The manifest is a file on `Ingest.Upload` under the `manifest.` prefix, sent before the files it lists, append-only; the run checksum is the SHA-256 of the final manifest." |
| CLAUDE.md §15 storage tree and the architecture's object storage layout | `robots/{robot_id}/runs/{run_id}/raw/{sensor}/`, `…/manifest.json` | the tree below; `processed/` and `reports/` keep their places under the run, keyed by the platform run UUID |
| ADR-0005 Decision, read-back | "read-back of the object's checksum" | "a full read-back of the object, re-hashed with SHA-256" (amendment section) |
| ADR-0015 and F-11's compatibility rule (`packages/sensor-schema/README.md`) | "a new minor version may … change a value under an `unconfirmed` pointer … Nothing under an unconfirmed pointer may be removed"; a new pointer needs a major | adds: a minor version may mark as unconfirmed an element it adds itself (RD9) |
| ADR-0010 Decision | "`ingest` creates analysis jobs in the same transaction that records the upload" | amended by ADR-0046 |
| ADR-0030 Consequences | object-storage clients: `api`, `ingest`, `worker`, `exporter`, `backup` | Nginx added (for `/files/`, TLS 1.3 only); `api` removed (it signs, it doesn't connect); note that browser-originated signed reads now reach RustFS through Nginx |
| ADR-0045 Consequences | "F-12 `ingest` inherits this exception unless its design decides otherwise" | note: `ingest` fails closed (§7) |
| `packages/proto/README.md` "Uploads" | `file_sha256`/`file_size` on the last chunk only; early VERIFIED on the first chunk | also allowed on any chunk; VERIFIED for any chunk of a verified file (§4.4); the reaction table of §4.6 |

The storage tree that replaces CLAUDE.md §15's run subtree:

```text
t/{tenant_id}/
  robots/{robot_id}/runs/{run_uuid}/
    raw/{capture_uuid}              capture files
    manifests/{seq}.json            accepted manifests that added entries
    processed/…  reports/…          unchanged (later items)
  staging/{upload_uuid}/{index}     chunks of files still uploading
  sites/…  backups/                 unchanged
```

## Technical Plan (Architecture)

### 1. Components and data flow

```text
 simulated robot (robot-sim)                         console (browser)
   │ gRPC, mTLS 1.3                                      │ HTTPS 443
   │ robot hostname :8444                                ▼
   ▼                                                 ┌───────┐  /v1, WebSocket  ┌─────┐
 ┌──────────┐  TLS 1.3, verify-full   ┌──────────┐   │ nginx │─────────────────▶│ api │
 │  ingest  │────────────────────────▶│ postgres │   └───────┘                  └─────┘
 └──────────┘                         └──────────┘       │ /files/: signed       │  ▲
   │ S3 API, TLS 1.3                    ▲    │ NOTIFY    │ GET/HEAD only,        │  │
   │                                    │    └───────────┼───────────────────────┼──┘
   ▼                                    │                │ TLS 1.3               │ SQL, TLS 1.3
 ┌─────────────────────────┐            │                ▼                       │ verify-full
 │ objectstore (RustFS,    │◀───────────┼────────────────┘                       │
 │ never published)        │            └────────────────────────────────────────┘
 └─────────────────────────┘
```

*   **`ingest`** (new service, `services/ingest`): one gRPC server listening on 8444 (ADR-0042: robots reach it on the robot hostname, like `robot-link` on 8443), on the `robot-edge` and `internal` networks. It reads the robot's identity from its client certificate (`@humanagi/robot-identity`), checks the certificate against its cache, and handles one file per stream. It writes PostgreSQL (with `NOTIFY` through the live bus) and object storage.
*   **PostgreSQL**: new tables (§5), written only by `ingest` through `@humanagi/db` with the tenant from the certificate; read by `api`. `api` receives `robot.captures.changed` through LISTEN/NOTIFY.
*   **Object storage**: one bucket, `humanagi`, created by `ingest` at start if missing; keys as in "Departures from the architecture".
*   **`api`**: two read endpoints for the robot page and short-lived signed links (§9).
*   **Nginx**: a new `/files/` location that passes signed GET and HEAD requests to object storage (§9).
*   **Console and design system**: the robot page's capture panel and upload line; `CaptureCard` (§10).
*   **`robot-sim`**: an upload client, a manifest builder and fault injection (§11).

### 2. The run manifest

**Schema.** `packages/shared/src/manifest/run-manifest.schema.json` (JSON Schema 2020-12, Ajv strict), exported with a TypeScript type. Outline:

```text
RunManifest {
  schema: "humanagi.run-manifest.v1"
  run_id: uuid                          // lower-case, hyphenated; must equal Chunk.run_id
  final: boolean
  entries: Entry[]                      // at least 1; at most 1,000 FileEntry per run (RD8)
}
Entry = FileEntry | LostEntry | SkippedEntry   // discriminated by "kind"
FileEntry {
  kind: "file"
  file_id: FileId                       // unique within the run
  slot: string                          // the sensor slot in the run's kit
  output: string                        // the descriptor output ID, e.g. "image"
  poi: string | null                    // as the robot names it
  task: string | null
  captured_at: date-time                // robot clock, informational (ADR-0041 §6)
  pose: MapPose | GeoPose | null
  size: integer 1..INGEST_MAX_FILE_BYTES
  sha256: 64 lower-case hex
  metadata: object                      // ≤ 2 KiB serialized, stored as sent (RD8)
}
LostEntry    { kind: "lost",    file_id: FileId, reason: string 1..500 }   // names a FileEntry of an earlier accepted manifest
SkippedEntry { kind: "skipped", skip_id: FileId, poi: string|null, task: string|null, slot: string|null, reason: string 1..500 }   // skip_id unique in the run
FileId = ^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$     // no leading dot; "manifest." reserved
```

A manifest file is at most 4 MiB; `ingest` checks the running byte count before parsing. The one primary limit is 1,000 file entries per run (RD10); with entries of at most about 2.5 KiB, a run's largest manifest stays near 2.5 MiB, so the 4 MiB cap follows from it and only guards against malformed input. What a robot does when a run reaches the limit is F-34's (§15).

**Evolution.** Unknown fields are refused (strict). Within v1, only optional fields may be added; a breaking change gets a new `schema` value. The schema joins the protocol freeze of ADR-0041: once the `robot-proto-v1-frozen` tag exists, its v1 changes are additive only.

**Transport.** A manifest is uploaded like any file, on `Ingest.Upload`, with `file_id` = `manifest.` followed by a suffix unique within the run. The recommended suffix is the first 16 hex characters of the manifest's own SHA-256 (`manifest.3fa9c2…`), so a reflashed robot can't reuse one. `run_id` on its chunks must equal the manifest's `run_id`. A manifest is processed in memory (§4.5), not written to a final key before it is accepted.

**Acceptance.** When a manifest's last chunk arrives, `ingest` checks it in this order:

*Validation* (no comparison yet):

| Check | Refusal |
| --- | --- |
| Not valid JSON, fails the schema, or `run_id` differs from the chunks' `run_id` | `MANIFEST_INVALID` |

*Comparison*, in one transaction: `INSERT … ON CONFLICT DO NOTHING` creates the run if needed (§3 binds its kit), then `SELECT … FOR UPDATE` locks it, and the manifest is compared with the entries already stored:

Entries are matched by identity: a `FileEntry` by `file_id`, a `LostEntry` by the `file_id` it names, a `SkippedEntry` by `skip_id`. Two entries with the same identity are equal only if every field is equal. The rows are checked in order; the first that applies decides:

| # | Manifest compared with stored entries | Result |
| --- | --- | --- |
| 1 | Every entry equals a stored entry, and the manifest isn't `final` unless the run already is (a duplicate, or an older subset arriving late) | VERIFIED, nothing stored |
| 2 | An entry with a stored identity differs from it; or a `lost` entry names a file that is unknown, already verified, or first listed in this same manifest; or the run is final and the manifest has an entry not stored; or it omits a stored entry while adding new ones | `MANIFEST_CONFLICT` |
| 3 | It would take the run past 1,000 file entries | `TOO_LARGE` |
| 4 | A new `FileEntry` whose slot or output doesn't resolve on the run's kit (§3) | `SENSOR_NOT_ATTACHED` |
| 5 | Every stored entry unchanged, plus new entries, or plus `final: true` | VERIFIED; the manifest is stored (§4.5), new entries inserted, data status recomputed (and the final checksum set, if `final`) |

A manifest is accepted whole or refused whole (brief Q7, kept in review as RD2). `UNKNOWN_RUN` isn't a manifest outcome: a chunk's `run_id` that isn't a UUID is refused on the stream's first chunk (§4.1), before anything is stored.

### 3. The run's sensor kit (RD2)

When a run's first manifest is accepted, `ingest` reads the robot's current sensor attachment (`app.sensor_attachments`, `detached_at IS NULL`) and stores its `assignment_id` on the run. No attachment refuses the manifest with `SENSOR_NOT_ATTACHED`; attaching a kit and retrying fixes it.

Every new `FileEntry` of the run, in that manifest and every later one, resolves against **the run's** assignment, even if that kit has since been detached (the assignment row stays in the tenant, so F-11's guarantee holds):

1.  the assignment's `snapshot`: the slot named by the entry, and that slot's sensor type ID and major version;
2.  the **highest stored minor** of that major in `app.sensor_descriptors` (F-11's rule): the output named by the entry, its data kind and `format`. That descriptor version is stored on the capture.

A slot or output that doesn't resolve refuses the manifest with `SENSOR_NOT_ATTACHED`; with the kit bound to the run, that only happens when the robot's configuration doesn't match its kit, which a person must fix.

When a later manifest arrives and the robot's current attachment differs from the run's, the run gets `kit_changed = true`, shown on the robot page. The entries still resolve against the run's kit.

The stored object's `Content-Type` comes from the output: data kind `image` with `format: jpeg` → `image/jpeg`, `format: png` → `image/png`; every other data kind → `application/octet-stream`. The robot never sets it.

**Descriptor change (RD6).** The `luxonis.oak-camera` descriptor has one output today, `capture_files` (`file`, viewer `download`). To show images, descriptor version 1.1 adds an output `image` (data kind `image`, viewer `image`, format `jpeg`, cardinality 0..unbounded), listed under `unconfirmed` and sourced from `docs/inputs/sensors/visual-samples/SOURCE.md` (created in P1). Adding an output is a minor change under F-11's rules, and marking an element that the same minor adds as unconfirmed becomes one too (RD9: F-11's rule, `compat.ts`, is amended in P1, with ADR-0015), and kits assigned under 1.0 pick it up, because the platform reads the highest stored minor. Whether the samples come from this camera is an Open Question.

### 4. Uploading a file

#### 4.1 The first chunk of a stream

A stream can start at any index: chunk 0 for a new file, or a later one when the robot resumes. Whatever index it starts with, `ingest` first checks, in order:

| Check | Refusal |
| --- | --- |
| The chunk's `run_id` is a UUID | `UNKNOWN_RUN` |
| For a data file: a run exists for this robot and `run_id` | `UNKNOWN_RUN` |
| For a data file: its `file_id` is a `FileEntry` of that run and its capture isn't `lost` | `NOT_LISTED` |

Then the stream takes the file's **stream token**: `upload_files` is upserted and its `stream_id` set to this stream, which returns `next_index` and the state. Any older stream for the same file loses the token; its next guarded write touches no row, and it is closed with gRPC `ABORTED` ("superseded"). A handler stops all work, storage included, as soon as its stream is cancelled or a guarded write touches no row, and it deletes objects only after a guarded transaction of its own touched a row. The reconnecting stream always belongs to the same robot, since the robot comes from the certificate and is part of the file's key.

#### 4.2 Each chunk

Every chunk is 1 byte to 1 MiB; a larger one gets `TOO_LARGE`. The running total must not exceed a data file's manifest `size` (`TOO_LARGE`) or `INGEST_MAX_FILE_BYTES` (default 2 GiB).

For chunk index `i`, with the file's next expected index `n`:

*   `i == n`: check the chunk's SHA-256 (`CHUNK_SHA256_MISMATCH`); write the staging object `t/{tenant}/staging/{upload_uuid}/{i}`; in one transaction, insert the `upload_chunks` row and set `next_index = i + 1` **where `stream_id` is this stream's and `next_index = i`**; answer RECEIVED. RECEIVED is never sent before that commit. If the update touches no row, the stream was superseded and is closed.
*   `i < n` with the stored chunk's SHA-256: answer RECEIVED again (the robot missed the ack). If the chunk has `last = true` and the file isn't verified yet, the last-chunk steps (§4.3) run again.
*   `i < n` with a different SHA-256, or `i > n`: `OUT_OF_ORDER`, with `ChunkAck.index` set to `n`, so the robot knows where to resume.

A data file with a single chunk (index 0, `last`) is written straight to its final key; no staging.

#### 4.3 The last chunk of a data file

The last chunk must carry `file_sha256` and `file_size`. Then, in this order:

1.  Assemble: if the capture is already `verified`, skip to §4.4. Otherwise stream the staging objects in order into one PUT to the capture's final key (`raw/{capture_uuid}`, known since the manifest listed it), checking each staging object's SHA-256 against its `upload_chunks` row and hashing the whole as it goes. The total must equal `file_size` and the entry's `size`, and the SHA-256 must equal `file_sha256`; otherwise `FILE_SHA256_MISMATCH` ("size or SHA-256 doesn't match"). The SHA-256 must also equal the manifest entry's; otherwise `FILE_SHA256_CONFLICT`.
2.  Read back: GET the whole final object and hash it again.
3.  Commit, in one transaction that first locks the run (`SELECT … FOR UPDATE`, so two files finishing at once can't both miss the last one), **only where `stream_id` is this stream's and the state is `receiving`**: the upload is `verified` and its chunk rows deleted; the capture is `verified` with its key; an `analysis_ready` row is inserted; the run's data status is recomputed; the robot's refusal rows for this `file_id` are deleted; `robot.captures.changed` is published through the live bus on this transaction.
4.  Answer VERIFIED.
5.  Delete the staging objects (best effort; the sweeper removes what's left).

**When assembly or read-back fails** (a corrupted staging object, a store error, a mismatch in step 2), `ingest` resets the file: in one transaction guarded by the stream token, it deletes the file's chunk rows and sets `next_index` to 0; if that touched a row, it then deletes the staging objects and any object at the capture's final key (a PUT is atomic, so this is a complete object whose commit never happened; the capture isn't `verified`, so nothing refers to it), and answers `STORAGE_ERROR`. The robot's next chunk gets `OUT_OF_ORDER` with index 0, and the file is sent again from the start. Because the reset discards every stored chunk, a corrupted staging object can't fail assembly repeatedly. A `FILE_SHA256_MISMATCH` or `FILE_SHA256_CONFLICT` at step 1 resets the file the same way before the refusal is sent.

**Crashes.** A crash before step 3 leaves the chunk rows in place; the robot re-sends its last chunk, which §4.2 recognises and steps 1–3 run again on the same final key. A crash between steps 3 and 4 leaves a committed file; the robot's next chunk of that file gets VERIFIED (§4.4).

#### 4.4 A file already verified (RD7)

Any chunk of a file that is already `verified` is answered VERIFIED at once, and nothing is stored. VERIFIED means the platform holds the bytes the manifest listed for this `file_id`, which it does. If the chunk carries a `file_sha256` or `file_size` that differs from the stored file, the robot's copy changed after it was listed; `ingest` logs `ingest.file.diverged` (warning) and still answers VERIFIED. A robot may send `file_sha256` and `file_size` on any chunk, not only the last, to get this answer early.

#### 4.5 Manifest files

A manifest's chunks are staged like any file, so RECEIVED stays durable, but nothing is written to a final key before acceptance. On its last chunk, `ingest` reads the staging objects into memory (at most 4 MiB), checks the size and SHA-256, parses, and runs §2's acceptance in one transaction holding the run lock:

*   If the manifest adds entries or sets `final`, the transaction allocates `seq` (the run's next number), inserts the entries, then, still inside the transaction, writes `manifests/{seq}.json` and reads it back, and commits. A crash before the commit leaves an object that the run's next manifest overwrites, since the same `seq` is allocated again; if no manifest follows, the small leftover object is accepted.
*   If it is a subset, or refused, nothing beyond staging was written, and the staging objects are deleted.

In every case the upload row is set `verified` (or reset, on a refusal), and VERIFIED or the refusal is answered. Any accepted manifest of a run, a duplicate too, also deletes that robot's refusal rows for the run's manifests.

#### 4.6 Reject reasons and what the robot does

The 11 non-zero `ChunkRejectReason` values (0 is `UNSPECIFIED`; the proto names carry the prefix `CHUNK_REJECT_REASON_`); 1–7 exist, F-12 adds 8–11, additively, before the `robot-proto-v1-frozen` tag (ADR-0041). The robot simulator (§11) and F-34 follow this table.

| # | Reason | Meaning | The robot |
| --- | --- | --- | --- |
| 1 | `CHUNK_SHA256_MISMATCH` | The chunk's bytes don't match its SHA-256 | Re-sends the chunk at once |
| 2 | `FILE_SHA256_MISMATCH` | The file's size or SHA-256 doesn't match what its last chunk claimed | Re-reads the file and re-sends from chunk 0, once; if refused again, sends a `lost` entry |
| 3 | `FILE_SHA256_CONFLICT` | The assembled file differs from its manifest entry (a file not yet verified) | Never retries the file; sends a manifest with a `lost` entry for it |
| 4 | `OUT_OF_ORDER` | Not the expected index | Resumes at `ChunkAck.index` |
| 5 | `TOO_LARGE` | A chunk over 1 MiB; more bytes than the entry's size or the limit; or a manifest that would take the run past 1,000 file entries | For a data file: never retries; sends a `lost` entry. For a manifest: F-34 decides (RD10); the simulator stops the run |
| 6 | `UNKNOWN_RUN` | `run_id` isn't a UUID, or no manifest has created this run | Sends the run's manifest first, then retries |
| 7 | `STORAGE_ERROR` | Object storage or the database failed; the file may have been reset | Retries with backoff from `ChunkAck.index` (0 after a reset) |
| 8 | `MANIFEST_INVALID` | The manifest isn't valid JSON or fails the schema or its code checks | Never retries those bytes; reports a software fault; keeps all files of the run |
| 9 | `MANIFEST_CONFLICT` | The manifest changes or removes accepted entries, or adds after `final` | As for 8 |
| 10 | `NOT_LISTED` | No accepted manifest lists this data file, or its capture is `lost` | Sends a manifest listing it, then retries; drops it if it declared it `lost` |
| 11 | `SENSOR_NOT_ATTACHED` | No kit was attached when the run's first manifest arrived, or a slot or output isn't on the run's kit | Retries with backoff (minutes); a person attaches the kit or fixes the robot's configuration |

Each refusal except 1, 4 and 7 upserts an `upload_refusals` row (count, first and last time). **One clearing rule:** a refusal row is deleted when the file it names is VERIFIED, when any manifest of its run is accepted (for a manifest's refusal), or when its run becomes terminal; rows are also removed after 30 days. The proto comments change to match:

*   `file_sha256` and `file_size`: "on the last chunk, and optionally on any chunk for an early VERIFIED";
*   `ChunkAck.index`: "for `OUT_OF_ORDER`, the index to resume from";
*   `FILE_SHA256_MISMATCH`: "the file's size or SHA-256 doesn't match";
*   `FILE_SHA256_CONFLICT`: "the assembled file differs from its manifest entry";
*   `UNKNOWN_RUN`: "`run_id` isn't a UUID, or no manifest has created this run".

A compatibility test covers each new value.

### 5. Data model

New migrations under `db/migrations/`, all tables in `app`, tenant-owned, `tenant_id` first in every key, forced RLS (D-14) with `tenant_isolation` policies `TO humanagi_ingest_rw, humanagi_tenant_rw, humanagi_owner`, composite foreign keys on `(tenant_id, id)` as F-11 does.

| Table | Columns | Keys and indexes |
| --- | --- | --- |
| `mission_runs` | `id` uuid; `site_id`, `robot_id`; `robot_run_id` uuid; `origin` (`robot`); `kind` (`inspection`); `assignment_id` (FK, set at the first manifest); `kit_changed` bool; `data_status` (`awaiting_files`, `all_accounted_for`, `abandoned`); `final_manifest_sha256`; `created_at`, `ended_at` | Unique `(tenant_id, robot_id, robot_run_id)`; index `(tenant_id, robot_id, data_status)`. Site set at creation from the robot, never updated. `origin` and `kind` follow brief Q8: F-18 adds `dispatch` and mission status, F-13 may add `mapping`, as values. |
| `run_manifests` | `id`; `run_id`; `seq`; `file_id`; `sha256`; `size`; `object_key`; `entry_count`; `final`; `accepted_at`; `correlation_id` | Unique `(tenant_id, run_id, seq)` and `(tenant_id, run_id, file_id)`. Only manifests that added entries or set `final` are stored. |
| `captures` | `id`; `run_id`; `robot_id`; `file_id`; `poi_ref`, `task_ref`, `slot`, `output` (as sent); `assignment_id` (FK, the run's); `descriptor_id`, `descriptor_version`, `data_kind`, `content_type`; `captured_at` (robot); `pose`, `metadata` (jsonb); `size`, `sha256`; `state` (`listed`, `verified`, `lost`); `lost_reason`; `listed_at`, `verified_at`; `object_key`; `manifest_id`; `correlation_id` | One row per `FileEntry`. Unique `(tenant_id, run_id, file_id)`; index `(tenant_id, robot_id, state)` for the backlog figure; index `(tenant_id, robot_id, verified_at DESC) WHERE state = 'verified'` for the latest captures. |
| `run_skips` | `id`; `run_id`; `poi_ref`, `task_ref`, `slot`; `reason`; `manifest_id` | One row per `SkippedEntry`. |
| `upload_files` | `id`; `robot_id`; `robot_run_id` uuid; `file_id`; `kind` (`manifest`, `capture`); `run_id` (FK, null until known); `next_index`; `bytes_received`; `state` (`receiving`, `verified`); `stream_id`; `started_at`, `last_chunk_at`, `verified_at`; `correlation_id` | Unique `(tenant_id, robot_id, robot_run_id, file_id)`; index `(tenant_id, state, last_chunk_at) WHERE state = 'receiving'` for the sweep. A manifest's row exists before its run. |
| `upload_chunks` | `(tenant_id, upload_file_id, index)`; `sha256`; `size`; `received_at` | Deleted in the commit that verifies their file. |
| `upload_refusals` | `(tenant_id, robot_id, robot_run_id text, file_id, reason)`; `run_id` (FK, null when no run exists); `count`; `first_at`, `last_at` | `robot_run_id` is text, so a non-UUID `run_id` refused with `UNKNOWN_RUN` can be recorded. Upserted on each recorded refusal; deleted by §4.6's clearing rule or after 30 days. |
| `analysis_ready` | `capture_id` (PK with `tenant_id`, FK); `run_id`; `correlation_id`; `ready_at`; `relayed_at` (null; F-20 sets it) | ADR-0046. |

A trigger refuses UPDATE and DELETE on `run_manifests`, UPDATE on `captures` rows whose state is `verified` or `lost`, and any DELETE on `captures` (a capture is never deleted); on `analysis_ready`, only `relayed_at` may be set, once, from null.

**Run data status.** `awaiting_files` from creation; `all_accounted_for` when the run has a final manifest and every capture is `verified` or `lost`; `abandoned` when the robot is retired with the run still `awaiting_files` (a SECURITY DEFINER trigger on `app.robots.retired_at`, as F-11's `sensor_attachments_end_on_robot_retire`, recorded in the ADR-0037 note; it locks each run before changing it). Every recomputation of data status locks the run first. Both ends are terminal; on either, the run's `upload_refusals` rows are deleted and `ended_at` is set. An abandoned run's listed captures drop out of the backlog figure.

**Capture state.** `listed` (manifest accepted) → `verified` (file committed) or `lost` (a `LostEntry` accepted). Both terminal.

**Policies on existing tables.** Under forced RLS, a role reads nothing from a table whose policy doesn't name it. The migration alters `tenant_isolation` on `app.robots`, `app.sensor_attachments` and `app.sensor_platform_assignments` to add `humanagi_ingest_rw`; its access stays SELECT-only, set by the grants in §8, as F-08 named `robot-link`'s role on `robot_presence`. `app.sensor_descriptors` is a platform catalogue table already readable by tenant roles; `humanagi_ingest_rw` gets SELECT on it.

### 6. Object storage

Bucket `humanagi`, path-style, keys as in "Departures from the architecture". Every key segment is a platform UUID or integer; nothing the robot chose appears in a key.

**Sweeper**, every 10 minutes in `ingest`, through two definer functions on a dedicated database connection (§8):

*   `app.ingest_sweep_stale(p_idle interval)` iterates every tenant (as `app.robot_link_reset_presence()` does) and resets every upload in `receiving` with no activity for 24 h (no chunk recorded and no stream opened on it), whatever its `next_index`: deletes its chunk rows, sets `next_index` to 0, changes the stream token (a stream still open on it is superseded), sets `last_chunk_at` to now so an upload the robot never resumes is visited again only after another 24 h, and returns `(tenant_id, upload_id)` so `ingest` deletes its staging prefix. The robot still holds the bytes and is told `OUT_OF_ORDER` with index 0 when it returns.
*   Orphan staging: `app.ingest_receiving_uploads()` returns every tenant with its uploads in `receiving` (a null upload for a tenant with none). For each tenant, `ingest` first lists `t/{tenant}/staging/`, then reads that list, and deletes a prefix only if it has no such upload **and** its newest object is over 1 hour old, so an upload created between the two reads is never touched.
*   Final objects that will never be verified are deleted by key, with no listing: `acceptManifest` returns the keys of captures a `LostEntry` makes `lost`, and `app.ingest_abandoned_captures(since)` returns the keys of listed captures in runs abandoned since the last pass.
*   `app.ingest_sweep_stale` also removes `upload_refusals` rows older than 30 days.
*   Interval, idle time and grace are settings in seconds (plan P4), short in the integration tests.

### 7. Robot identity, certificates and database outages

*   **Identity** from the client certificate through `@humanagi/robot-identity`, as `robot-link` does. Chunks name only `run_id` and `file_id`; the tenant and robot always come from the certificate.
*   **Certificate cache.** `robot-link`'s cache reloads the certificate list every 30 s and immediately on a `robot.certificate.changed` event; after each load it re-checks every open connection and closes those whose certificate is no longer current. With no successful load for 60 s it is **stale**; `robot-link` then keeps robots that were connected for up to a 15-minute **ceiling** (ADR-0045). `CertificateCache` and its identity checks move from `services/robot-link/src/certs/` into `@humanagi/robot-identity` (server-only export). The move adds one option, an event prefix (default `robot_link`, so `robot-link`'s logs and tests are unchanged; `ingest` uses `ingest`).
*   `ingest` loads the list with the existing `certificateList(client)` over `app.robot_link_certificates()` (now also granted to `humanagi_ingest`), on a connection from `openDedicatedClient` so a busy pool can't starve it — both from `packages/db/src/robot-link.ts`, which `@humanagi/db` already exports (nothing is re-exported).
*   **Fail closed** (ADR-0045 note): `ingest` sets the ceiling equal to the stale limit, 60 s, so the ceiling never extends past it. Like `robot-link`, `ingest` listens for `robot.certificate.changed` through the live bus, so a revocation acts at once; the 30 s reload is the backstop. With no successful load for 60 s, new streams are closed at connection (`UNAVAILABLE`) and open ones closed. After each load, open streams whose certificate is no longer current are closed with `UNAUTHENTICATED`, as `robot-link` does; each stream also closes at its certificate's `notAfter`. Database errors inside a stream end it with `STORAGE_ERROR`.

### 8. Database roles and entry points

*   `humanagi_ingest` (login, password `INGEST_DB_PASSWORD`): holds `humanagi_robot_gateway`; may `SET ROLE` to `humanagi_ingest_rw` only through `@humanagi/db`'s transaction (ADR-0044), with the tenant from the certificate. Executes `app.robot_link_certificates()`, `app.ingest_sweep_stale()`, `app.ingest_receiving_uploads()` and `app.ingest_abandoned_captures()` (the last three SECURITY DEFINER, recorded as relaxations in the ADR-0037 note, like `robot-link`'s); may LISTEN on the live bus channel.
*   `humanagi_ingest_rw` (tenant role, never logs in): SELECT, INSERT, UPDATE on the §5 tables (DELETE only on `upload_chunks` and `upload_refusals`); SELECT on `robots`, `sensor_attachments`, `sensor_platform_assignments`, `sensor_descriptors`. No audit grant: uploads and refusals are robot data, not changes people or integrations make (brief Q6).
*   `humanagi_tenant_rw` (`api`): SELECT on all eight §5 tables (the catalog-driven tenancy tests read every tenant table); `api` queries four of them.
*   `packages/db/src/ingest.ts`: `ingest`'s entry points (listed with their signatures in the plan's Contracts). Each is one transaction and a **named exempt write** with the fixed reason "robot uploads (F-12)" (ADR-0044: exempt writes are named, never passed in); `ingest.ts` joins the `auditExempt` allow-list in `eslint.config.js`. Entry points that publish take a `LiveBus` and call `publish(event, tx)`, as `robot-link` does; no NOTIFY appears outside `live-pg.ts`.

### 9. Files to the browser: signed links through Nginx

*   `api` signs a SigV4 presigned GET (5-minute expiry) for `https://objectstore:9000/humanagi/{key}`, with `response-content-type` set to the capture's stored type and, for anything that isn't an image, `response-content-disposition=attachment`. Signing needs only the credentials and endpoint; `api` opens no connection to object storage — this is the one place the design states it, and other sections refer here. It returns the same path and query under `/files/`.
*   Nginx `location ~ ^/files/humanagi/t/[0-9a-f-]{36}/` (anything else under `/files/` gets 404 at Nginx) allows GET and HEAD only and forwards to `https://objectstore:9000/` with `Host: objectstore:9000` (so the signature matches), `proxy_ssl_protocols TLSv1.3`, `proxy_ssl_verify on` against the internal CA, and no buffering to disk. It adds `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'` and `Cache-Control: private, max-age=300`. Object storage checks the signature; an unsigned or expired request fails there. The console's `img-src 'self'` already allows these same-origin links.
*   Credentials (RD3): `api` and `ingest` both use the object store's access key from `.env` in F-12; see Risks.

### 10. API, live events and console

**Endpoints** (`api`; roles that may view the fleet — every tenant role, CLAUDE.md §6; site-scoped; JSON Schemas):

*   `GET /v1/sites/{siteId}/robots/{robotId}/captures?limit=&cursor=`: verified captures of runs **recorded at that site**, newest `verified_at` first, each with POI, task, slot, output, data kind, size, `verified_at`, run ID, and a signed `fileUrl`.
*   `GET /v1/sites/{siteId}/robots/{robotId}/uploads`: for the robot's runs at that site, `{ listedFiles, listedBytes, runsAwaiting, kitChanged, refusals: [{ runId, fileId, reason, count, lastAt }] }`. Refusals with no run (for example `UNKNOWN_RUN`, or a first manifest refused) are included on the page of the robot's current site, with `runId: null`.

A robot moved to another site shows, on each site's page, only the runs recorded there.

**Live event.** `robot.captures.changed` `{ tenantId, siteId, robotId }` (IDs only; added to `live-event.schema.json`), published in the commit transaction of a verified file, an accepted manifest and a new refusal. The console refetches both endpoints (debounced) and adds `["robot-captures"]` and `["robot-uploads"]` to `SITE_RELOAD_KEYS`, the query keys F-10 and F-11 reload when a site subscription is (re)established. While the panel is visible it also refetches at 80 % of the link lifetime, `SIGNED_LINK_TTL_S` (300 s), one constant shared with `api`'s signer, so links don't expire on an idle page.

**Robot page.** The "Latest capture" panel shows up to six `CaptureCard`s. Under it, one line: "12 files · 38 MB listed, not yet verified" (or "All uploaded"), a "Sensor kit changed during a run" notice when `kitChanged`, and, if any, "2 files refused" with a disclosure listing each file, its reason in plain words ("Checksum doesn't match the manifest", "Sensor not on the run's kit") and its last time. The robot's last-seen time is already on the page.

**`CaptureCard`** (`packages/design-system`, under [F-01's contribution contract](../design-system/CONTRIBUTING.md); stories in both themes with axe): media (`image` data kind: the image, `object-fit: contain` on `bg-raised`, never theme-tinted; anything else: a file icon, the size, and a Download link), POI reference (or "No POI"), sensor and output, "Received 10:42 · 4 min ago" in the site timezone, and "Not analysed yet" in `text-muted`. No severity badge until F-20/F-22 produce one. Keyboard reachable; the image has alt text "{output} at {POI}". Images are shown full size, scaled down; thumbnails come with image processing in F-20.

### 11. Simulator

`packages/robot-sim` gains:

*   `upload.ts`: an `Ingest.Upload` client on the robot's credentials (port 8444): sends `file_sha256` and `file_size` on its first chunk (for an early VERIFIED, §4.4) and on its last (§4.3), resumes from `OUT_OF_ORDER`'s index, deletes a file only after VERIFIED, and follows §4.6 for every refusal (no endless retries).
*   `manifest.ts`: builds append-only manifests with suffixes from their own SHA-256 and sends the newest unsent one before any file it lists.
*   Scenario steps for captures (`capture`, `skip`, `lose`, `finish`) and fault injection (drop the stream after chunk k, corrupt a chunk, a wrong file hash, an unknown slot, a second stream on the same file, a kit change mid-run).
*   Fixtures: the two real JPEGs committed in `docs/inputs/sensors/visual-samples/samples/` (CLAUDE.md §5.2; `SOURCE.md` there describes the set, which otherwise stays local), read by path; synthetic byte payloads under `fixtures/synthetic/`.
*   `dev:fleet` uploads only with `--uploads` (off by default, so 50 dev robots don't fill a laptop disk); the seed attaches a kit to the robots that upload.

### 12. Deployment and internal TLS

*   `services/ingest/Dockerfile` and a compose service `ingest` (networks `internal` and `robot-edge`; health check; `restart: unless-stopped`). It listens on 8444 inside the container. Compose publishes it as `${INGEST_BIND:-127.0.0.1}:${INGEST_PORT:-9444}:8444`, the same pattern as `robot-link`'s `${ROBOT_LINK_PORT:-9443}:8443`: the dev stack uses host port 9444; an install sets the published port so robots reach 8444 on the robot hostname (ADR-0042 note).
*   Robot-facing server certificate issued by the dev robot CA (`dev-robot-ca.sh ingest`), as for `robot-link`; internal clients verify the internal CA: PostgreSQL `verify-full`, object storage TLS 1.3 minimum.
*   `INGEST_DB_PASSWORD` in `dev-secrets.sh`, `.env.example`, `provision-roles.sql`; `wait-healthy.sh` waits for `ingest`.
*   `check-isolation.sh` probes: on `ingest`, TLS 1.2 refused and TLS 1.3 accepted on 8444, a client without a certificate refused, its PostgreSQL session encrypted (`pg_stat_ssl`), and no route out (rule 14); on Nginx, `/files/minio/health` is not forwarded (404), an unsigned request is refused by object storage (403), POST is refused, and the running configuration's `/files/` block sets `proxy_ssl_protocols TLSv1.3` and `proxy_ssl_verify on` (object storage itself accepts TLS 1.2, ADR-0030, so this setting is what enforces the version). `apps/console/e2e/image/headers.spec.ts` and `apps/console/e2e/fleet/files.spec.ts` check the paths, methods, headers and signatures in more detail.

### 13. ADR-0046: ready-for-analysis rows

Written in this PR, status Accepted, amending ADR-0010:

*   `ingest` writes one `analysis_ready` row per verified capture in the transaction that commits the capture. It creates no job.
*   The job queue (F-20) relays each row into jobs: in one transaction per row, it creates the jobs for the capture's analysers and sets `relayed_at`, keyed `(capture_id, analyser)` so a retry neither duplicates nor skips. Rows written before F-20 are relayed the same way (the backfill).
*   The correlation ID is stored on the row and copied into each job's payload.
*   The relay polls at least every 10 s (or listens for a notify), so it adds at most 10 s to NFR-04's 15-minute budget.
*   Why a separate table and not a column on `captures`: `captures` rows are immutable once `verified` (§5), and the relay marks only its own table.
*   Consequence: until F-20, captures are verified and stored but not analysed; the console says "Not analysed yet".

### 14. Observability

*   Structured logs with tenant, robot, run, file and correlation ID: `ingest.stream.opened`, `ingest.stream.closed` (with reason: done, superseded, certificate, outage), `ingest.file.verified`, `ingest.file.reset`, `ingest.manifest.accepted`, `ingest.refused` (with reason), `ingest.readback.mismatch` (error), `ingest.storage_failed` (warning: a store error on the final object, the file is reset), `ingest.file.diverged` (warning, RD7), `ingest.cache.*`, `ingest.sweep`. The build notes list the other events.
*   `ingest.stats` every 60 s: open streams, chunks and bytes received, files verified, files reset, refusals by reason, p95 time from last chunk to VERIFIED, read-back mismatches, storage errors, staging folders left after the last sweep (`staging_folders`: uploads with staged chunks), certificate cache age.
*   Correlation ID: taken from gRPC metadata `x-correlation-id` if it matches `^[A-Za-z0-9-]{1,64}$`, otherwise generated per stream; stored on the rows the stream writes (`upload_files`, `run_manifests`, `captures`, `analysis_ready`), so incident logs need no joins.
*   Readiness: not ready while the certificate cache is empty or stale, or the bucket check fails.

### 15. Forward notes

*   **F-13**: decides whether map uploads are runs of `kind = 'mapping'` or another path through `ingest`.
*   **F-15**: POI references in `captures.poi_ref` are text; F-15 adds a nullable resolved POI key and a reconciliation step.
*   **F-18**: dispatch creates the `mission_runs` row first (`origin = 'dispatch'`) and the robot's first manifest attaches to it; mission status is a new column, separate from `data_status`; an operator action closes a run that will never finish (→ `abandoned`); before dispatch exists, either raise the 1,000-entry run limit or support a mission spanning several runs (RD10).
*   **F-20**: installs pg-boss; relays `analysis_ready` (ADR-0046); moves `withJobTenant` (today `services/api/src/db/jobs.ts`, `api`'s helper that sets the tenant for a job) into `@humanagi/db` if a worker outside `api` needs it; image thumbnails for the capture panel.
*   **F-26** (push export) and **F-25** (webhooks): trigger "run uploaded" on `all_accounted_for`; a mission may complete as several runs if F-18 keeps the run limit (RD10).
*   **F-29** (install): create a GetObject-only object-store key for `api` and a read/write key for `ingest`, once F-30 confirms RustFS users and bucket policies (RD3); put the object-store volume on a filesystem separate from PostgreSQL's, so a full store can't stop the database.
*   **F-30**: the RustFS pilot suite adds presigned GET through a proxy, streaming PUT of assembled files, users and bucket policies (RD3), crash durability after a 200 response (RD4), whether an aborted PUT leaves the earlier object intact, and the ADR-0005 load test; making the bucket name and the Nginx upstream configurable for a customer's own S3.
*   **F-34**: sends manifests first, append-only, with SHA-256 suffixes; follows §4.6; reports the robot-side queue in `StateSnapshot`; keeps local copies for a configurable time after VERIFIED (default 72 h; RD4); puts each sensor unit's serial in its file entries' `metadata` so the platform can check the kit (RD2); inherits F-11's legacy notes (legacy `sensor_type`, the thermal sidecar, the sidecar serial); decides what a robot does when a run reaches 1,000 file entries (RD10); may add delta manifests chained by `base_sha256` if manifests grow large.
*   **F-42**: depends on F-34.
*   **F-44, storage quotas and retention** (new): per-tenant byte quotas with a disk-pressure refusal, and retention of captures, objects and `upload_refusals` (NFR-06) (RD5).

## Capacity and limits

The design's figures, with what is assumed and what is measured later:

*   **One chunk in flight per stream.** The robot sends chunk `i + 1` after RECEIVED for `i`. Each chunk costs one staging PUT, one database commit and one round trip. A robot opens one stream per file; the sizing assumes up to 4 concurrent streams per robot (F-34 sets the actual limit).
*   **Four passes per multi-chunk file**: staging write, staging read, final write, read-back. Three happen before VERIFIED. A single-chunk file (≤ 1 MiB) costs two: final write and read-back. Real capture sizes are unknown (Open Questions); F-11's ultrasonic WAV alone is about 11 MiB, so at least ultrasonic captures will be multi-chunk.
*   **Sizing assumption**, to be confirmed by the ADR-0005 load test (F-30): 20 robots docking at once, each uploading up to 2 GiB in a one-hour dock window — about 40 GiB per hour uploaded, about 160 GiB per hour of object-storage traffic (four passes), and about 11 chunk commits per second. One host (D-02) is expected to be bound by disk throughput, not by `ingest`.
*   **Database rows.** `upload_chunks` rows exist only while their file uploads. `captures`, `run_manifests` and `analysis_ready` grow with captures; retention is the new quotas and retention item's.
*   **Manifests.** Each repeats earlier entries. A 300-POI run that sends one manifest per POI uploads about 13 MiB of manifests in total with entries of about 300 bytes (no metadata), and up to about 110 MiB with the full 2 KiB of metadata per entry; F-34 can batch POIs or add delta manifests. One manifest stays under 2.5 MiB (RD10).
*   **Storage.** Not bounded in F-12 beyond the per-file limit (2 GiB), the run limit (1,000 file entries) and the disk. A full disk shows as a rising `STORAGE_ERROR` count; the robot keeps its files. On one host it can also stop PostgreSQL (Risks).

## Traceability to the backlog entry

| F-12 backlog bullet | Where |
| --- | --- |
| Stub `mission_runs` and `pois` | §5 (`mission_runs`); `pois` dropped, "Departures from the backlog" |
| pg-boss, job rows in the same transaction | §13, "Departures from the backlog" |
| Run manifest JSON Schema in `packages/shared` | §2 |
| `Ingest.Upload`, 1 MiB chunks, SHA-256, run checksum, read-back, VERIFIED | §4, §2 |
| Resume; the robot never deletes unverified data | §4.2–§4.4, §11, CUJ 2 |
| Current certificate, F-08 cache rules, closed within 60 s | §7, CUJ 4 |
| Capture metadata and jobs in one transaction; `upload_chunks` and `captures` | §4.3 step 3, §5 |
| Robot dashboard shows latest captures | §10 |
| Correlation ID reaches the job payload | §14, §13, "Departures from the backlog" |
| Internal TLS for `ingest`; `check-isolation.sh` | §12 |
| `api`'s object-storage client TLS 1.3 | `api` makes no connection; Nginx hop in §9, "Departures from the backlog" |
| CaptureCard in the design system | §10 |
| From F-11: `(assignment_id, slot)` | §3 |
| From F-11: legacy `sensor_type`, thermal sidecar | moved to F-34, "Departures from the backlog" |

## Risks & Mitigations

| Risk | Mitigation or acceptance |
| --- | --- |
| **Shared object-store key** (RD3). `api` (internet-facing) and `ingest` hold one key that can read, write and delete every tenant's files; a compromised `api` could delete captures robots have already deleted. | Accepted for F-12. `api` never connects to object storage, which narrows what its key is used for in code, not what the key allows. Per-service keys: F-30 verifies RustFS users and policies, F-29 provisions them at install. |
| **One copy after VERIFIED** (RD4). Until the nightly object-store copy, a disk failure loses the day's captures; RustFS's fsync-before-ack is assumed. | Accepted against NFR-07 for F-12. F-34 keeps robot copies 72 h after VERIFIED (configurable); F-30 tests crash durability. |
| **Kit swap before a whole run is uploaded** (RD2). A run captured entirely offline under kit A, and first uploaded after kit B was attached, is bound to kit B. Captures made after the run's assignment was withdrawn are still credited to the earlier tenant's assignment. | Mid-run swaps are caught (`kit_changed`). Both cases are accepted until F-34 puts sensor serials in file entries for the platform to check. |
| **Storage abuse or a full disk** (RD5). A robot with a current certificate can create runs and files up to the disk. On one host (D-02), a full disk also stops PostgreSQL's WAL, taking `api`, `robot-link` and every tenant down. | Accepted for F-12. `STORAGE_ERROR` counts in stats; the robot keeps its files; certificate revocation stops a stolen certificate within 60 s. F-29 puts the object store on its own filesystem; phase-2 monitoring alerts on free space; quotas come with the new storage item. |
| **Runs that never end** (RD5). A robot that never sends a final manifest leaves a run `awaiting_files`. | Retirement abandons it (§5); an operator action follows in F-18. |
| **Staging build-up.** Abandoned uploads keep staging objects up to 24 h. | Bounded by the sweeper (§6); visible as "staging objects" in stats. |
| **A blocked run.** A robot whose manifest is refused uploads nothing more for that run until fixed. | Intended (brief Q7, RD2); the reason is on the robot page and §4.6 tells the robot what to do. |
| **Four passes per multi-chunk file.** A multi-chunk file costs four object-storage passes (three before VERIFIED); a single-chunk file costs two. | Measured by the F-30 load test; incremental multipart assembly is the fallback if it binds (Alternatives). |
| **Camera assumption.** The sample images are attached to the Luxonis descriptor. | If wrong, a new descriptor is added and the fixture header changes; F-12's behaviour is unaffected. |
| **Customer-owned S3.** The bucket name and Nginx upstream are fixed. | F-12 supports the bundled store only; F-30 makes them configurable. |
| **Unpiloted object-store behaviour.** The chosen path relies on streaming PUTs up to 2 GiB, presigned GETs through a proxy with response overrides, fsync before a 200, and an aborted PUT leaving the earlier object intact; none is in ADR-0012's pilot list yet. | All four join the F-30 pilot suite (§15); the stack tests exercise the first two on RustFS 1.0.x. |
| **Concurrency.** Superseded streams, parallel file commits and sweeps run at the same time as uploads. | Stream-token guards on every write (§4.1), a run lock on every status change (§5), a 1-hour grace on orphan deletion (§6); each has a test. |

## Alternatives Considered

Labels: **Rejected by author (brief Qn)** — decided in the brainstorm ([RFC](RFC-F-12-upload-integrity.md)); **Rejected in drafting** — chosen while writing the Technical Plan, approved section by section; **Rejected in review (RDn)** — settled in `/egm:egm-review` by the review decision named; **Rejected in review (Stage n)** — raised and settled in that review stage without a separate decision.

### Which robots F-12 serves

*   **An upload bridge in the shim, so today's robots upload in F-12.** The shim would take the legacy `UploadSensorDataStream` (5 MiB chunks, sidecars, no manifest), build manifests and feed `ingest`. Rejected by author (brief Q13): a second upload path, removed again at F-34, for robots that will get the reworked agent (F-33, F-34); F-41 already rejected it. Gating F-42 on F-34 removes the gap it was meant to fill.
*   **Cut robots over before F-34 and let captures queue on their disks.** Rejected by author (brief Q13): for as long as the gap lasts, captures reach neither platform and nothing is analysed; disk space on the robot becomes the limit.

### Where a run comes from

*   **Strict runs: refuse any file for a run the platform didn't dispatch.** Rejected by author (brief Q2): dispatch doesn't exist until F-18, and operators can start missions on the robot itself; refusing those runs would leave data stuck on robots.

### How manifests change

*   **Latest manifest wins (revisioned manifests).** A newer manifest may drop or change entries; the robot numbers its manifests and the highest wins. Rejected by author (brief Q2): it needs sequence ordering, a rule for robots whose counter resets after a reflash, and "un-listing" captures that may already be ready for analysis. Append-only manifests with `lost` and `skipped` entries cover the same cases, and rule 6 already asks for a recorded reason when a POI is dropped.
*   **Keep the first manifest and refuse later ones.** Rejected by author (brief Q2): a robot uploading during the mission must be able to add entries after each POI.
*   **Delta manifests chained by `base_sha256`**, carrying only new entries. Rejected in review (Stage 5), deferred: two manifest forms to validate, and the robot must remember the last accepted hash; at phase-1 volumes (about 300 entries per run) full manifests are small. Forward note to F-34.
*   **A dedicated `Manifest` message on `Ingest` or on Robot Link.** Rejected in drafting: a new RPC or envelope body for one JSON file, while `Ingest.Upload` already gives chunking, checksums, resume and read-back; uploads stay on `Ingest.Upload` (rule 20).

### When files may arrive

*   **Accept files before their manifest.** Files would be stored unlisted and claimed when a manifest arrives. Rejected by author (brief Q3): an unlisted file has no POI, task or sensor, so analysis and the robot page wait until the run ends (on a two-hour route, a fault at the first POI raises nothing for two hours), and it adds a store of files nothing claims. Manifest first costs one small file per upload batch. It removes unlisted storage; it doesn't bound storage as a whole (Risks).

### How sensors are matched

*   **Accept captures whose sensor can't be matched, as plain downloads.** Rejected by author (brief Q7): they could never be shown or analysed, and they'd lose F-11's guarantee; refusing keeps the data on the robot until fixed.
*   **Store the slot as sent and resolve the assignment later.** Rejected by author (brief Q7): by the time it's resolved, the kit may have moved to another tenant.
*   **Resolve each entry against the robot's current attachment.** Rejected in review (RD2): an offline run uploaded after a kit swap is credited to the new kit, and a kit detached with no replacement blocks the run forever. Binding the kit at the run's first manifest fixes both.
*   **Accept the resolvable entries of a manifest and refuse the rest.** Rejected in review (RD2): REJECTED would then mean "partly applied", a harder contract for F-34; with the kit bound to the run, an unmatched slot only comes from a misconfigured robot, which a person must fix anyway.

### Where chunks wait

*   **A local staging volume on `ingest`.** Halves object-storage passes (staging stays on a local volume). Rejected by author (brief Q4): `ingest` becomes stateful (a volume to size, keep across upgrades and clean up) and harder to run twice later.
*   **Acknowledge every fifth chunk, so each S3 multipart part is 5 MiB.** Rejected by author (brief Q4): up to 4 MiB re-sent after every drop, and the robot must keep five chunks in flight, which the contract doesn't describe.
*   **Incremental multipart assembly with background finalize.** Upload each run of five chunks as a multipart part while the file arrives, finish with `CompleteMultipartUpload`, and let the robot ask again for VERIFIED. Rejected in review (Stage 5): the robot would have to poll for VERIFIED after its last chunk (a new contract), each part couples five chunk acknowledgements to one part upload, and multipart state (upload IDs, part ETags) must be stored and aborted on sweep; kept as the fallback if the F-30 load test shows the four passes bind.
*   **Keep chunks in memory until the file is complete.** Rejected in drafting: RECEIVED would not be durable, so an `ingest` restart leaves holes the robot never fills (Goal 2).

### Concurrent streams

*   **A 60-second lease per file and a `FILE_BUSY` reason.** Rejected in review (RD1): it makes an expected failure (a Wi-Fi drop and an immediate reconnect) wait up to 60 s, wasn't renewed while a large file was finalized, and would freeze a reason into the protocol. gRPC keepalive already ends dead streams; the stream token lets the newest stream take over.

### Read-back

*   **Read back only the object's checksum header (`x-amz-checksum-sha256`).** Cheaper. Rejected by author (brief Q5): it proves only that the store recorded a checksum, not that the stored bytes hash to it; re-hashing the bytes proves the copy.

### Analysis jobs

*   **Install pg-boss in F-12 and enqueue one generic `capture.ready` job per capture.** Meets rule 11 as written. Rejected by author (brief Q1): the `analysis_ready` row serves the same purpose without a queue nobody consumes until F-20; ADR-0046 amends the rule's wording instead.
*   **Create analysis jobs per capture now, with nothing consuming them.** Rejected by author (brief Q1): no task or analyser exists to name the queue, and pg-boss's expiry would push them all into the dead-letter queue before F-20.

### Conflicts and refusals

*   **Store conflicting files and flag the run for a person to review.** Rejected by author (brief Q6): with manifest first and append-only manifests, a conflict can be refused instead, so the platform never holds a disputed state.
*   **Raise an alarm or an audit entry for refusals.** Rejected by author (brief Q6): refusals are a robot-side problem the platform reports; the audit chain records changes people and integrations make.

### Upload backlog

*   **A robot-reported queue field in `StateSnapshot` in F-12.** Rejected by author (brief Q10): with manifest first, the platform's own figure covers online robots, and the field touches the proto, `robot-link`, the presence table and the console. F-34 already owns it.

### Files to the browser

*   **`api` streams file bytes to the browser.** Rejected by author (brief Q12): the browser would never get a signed link (rule 10 would need an ADR), and large files would pass through the process that serves REST and live updates.
*   **Publish object storage on its own hostname for signed links.** Rejected in drafting: rule 14 keeps data ports unpublished; it would also need a second public hostname and certificate for every install.

### Object-store credentials

*   **Per-service keys in F-12** (a GetObject-only key for `api`, a read/write key for `ingest`, created at install). Rejected in review (RD3), for now: RustFS users and bucket policies aren't in the ADR-0012 pilot list, and the install tool (F-29) doesn't exist yet; forward notes to F-30 and F-29.

### Object keys

*   **The architecture's `raw/{sensor}/` layout with robot-chosen names.** Rejected in drafting: robot-chosen strings in keys need escaping rules and allow collisions; platform UUIDs are stable and the sensor is in the database. People browse the export layout (CLAUDE.md §13), not internal keys.

### `ingest` during a database outage

*   **Inherit ADR-0045's 15-minute exception, as `robot-link` does.** Rejected by author (brief Q11): `ingest` can't make a chunk durable without PostgreSQL, so keeping streams open accepts nothing; closing them makes the robot retry later, and the robot keeps every unacknowledged chunk.

### The `pois` stub

*   **Create a minimal `pois` table now, as the backlog says.** Rejected by author (brief Q9): nothing in F-12 reads or writes it, and it would fix the shape of POIs before F-15 designs them.

## Detailed Implementation Plan

Five phases, each one commit on `develop`. Every phase passes the baseline — `pnpm lint` (run at the repository root), `pnpm typecheck`, `pnpm test`, `pnpm check:docs` — plus the checks it names. No phase starts before the previous one is committed. Every file entry says **Create**, **Modify**, **Delete** or **Move**, with its full repository path; bullets without one are notes. A phase that adds a dependency also updates `pnpm-lock.yaml`.

Conventions used below: a **synthetic header** is the first line of a synthetic fixture saying it is synthetic (CLAUDE.md §5.2), as a comment or a `$comment` field; "both themes with axe" means the axe accessibility check passes in the light and the dark theme.

### Contracts

The signatures the phases implement, in TypeScript shorthand. Names are final. Entry types (`RunManifest`, `FileEntry`, `LostEntry`, `SkippedEntry`, `FileId`, `SkipId`) come from §2; `db` is `@humanagi/db`'s core database, `client` a dedicated client from `openDedicatedClient`, `live` a `LiveBus`; `s` is a `Scope` throughout.

```ts
// packages/shared/src/manifest/index.ts
validateManifest(json: unknown): { ok: true; manifest: RunManifest } | { ok: false; pointer: string; message: string }
    // schema (Ajv 2020, strict, patterns instead of formats), then code checks:
    // metadata ≤ 2 KiB serialized per entry; unique file_id and skip_id. The schema's maxItems (10,000 entries)
    // is only a safety bound; the 1,000-file-entry run limit is checked in compareManifest (row 3), never here
type StoredEntries = { final: boolean; files: Map<FileId, { entry: FileEntry; state: "listed" | "verified" | "lost" }>;
                       lost: Map<FileId, LostEntry>; skips: Map<SkipId, SkippedEntry> }
compareManifest(stored: StoredEntries, incoming: RunManifest): ManifestOutcome
type ManifestOutcome =                                   // §2's rows, in order
  | { kind: "duplicate" }                                // row 1
  | { kind: "conflict"; identity: string; why: string }  // row 2
  | { kind: "too_large" }                                // row 3
  | { kind: "append"; files: FileEntry[]; lost: LostEntry[]; skips: SkippedEntry[]; final: boolean }  // row 5
    // row 4 (SENSOR_NOT_ATTACHED) is decided by acceptManifest against the database

// packages/db/src/ingest.ts — each one transaction under humanagi_ingest_rw, a named exempt write ("robot uploads (F-12)")
type Scope = { tenantId: string; robotId: string; siteId: string; correlationId: string }
    // siteId: the robot's current site from the certificate cache; run events name the run's own site instead
type RecordedReason = "FILE_SHA256_MISMATCH" | "FILE_SHA256_CONFLICT" | "TOO_LARGE" | "UNKNOWN_RUN"
  | "MANIFEST_INVALID" | "MANIFEST_CONFLICT" | "NOT_LISTED" | "SENSOR_NOT_ATTACHED"     // §4.6: 2, 3, 5, 6, 8–11
openUpload(db, s: Scope, a: { robotRunId: string; fileId: string; kind: "manifest" | "capture"; streamId: string })
  : Promise<{ uploadId: string; nextIndex: number; bytesReceived: number; state: "receiving" | "verified";
              capture?: { id: string; objectKey: string; size: number; sha256: Buffer; contentType: string } }
          | { refused: "UNKNOWN_RUN" | "NOT_LISTED" }>
recordChunk(db, s, a: { uploadId: string; streamId: string; index: number; sha256: Buffer; size: number })
  : Promise<"recorded" | "superseded">
storedChunks(db, s, uploadId: string): Promise<{ index: number; sha256: Buffer; size: number }[]>
commitCaptureFile(db, live: LiveBus, s, a: { uploadId: string; streamId: string; captureId: string })
  : Promise<"verified" | "superseded">
    // locks the run; sets the capture verified and inserts its analysis_ready row; updates the run's data status;
    // clears the file's refusals (§4.6); publishes robot.captures.changed
resetUpload(db, s, a: { uploadId: string; streamId: string }): Promise<"reset" | "superseded">
acceptManifest(db, live: LiveBus, s, a: { uploadId: string; streamId: string; siteId: string; manifest: RunManifest;
                sha256: Buffer; size: number; writeObject: (key: string) => Promise<void> })
  : Promise<{ outcome: "duplicate" | "appended"; runId: string; lostObjectKeys: string[] }
          | { refused: "MANIFEST_CONFLICT" | "SENSOR_NOT_ATTACHED" | "TOO_LARGE" } | "superseded">
    // order: (1) for a new run, resolve the robot's attachment — none refuses SENSOR_NOT_ATTACHED with nothing written;
    // (2) insert the run with assignment_id (ON CONFLICT DO NOTHING) and lock it; (3) compareManifest; (4) resolve new
    // entries' slots (row 4); (5) on a refusal, write nothing and reset the manifest's upload row; on append, allocate seq,
    // insert the manifest, capture and skip rows, call writeObject (PUT + read-back), set the upload row verified, commit.
    // A duplicate still sets kit_changed when the attachment differs.
recordRefusal(db, live: LiveBus, s, a: { robotRunId: string; fileId: string; reason: RecordedReason; runId: string | null }): Promise<void>
// dedicated connection (openDedicatedClient), definer functions:
sweepStale(client, idleSeconds: number): Promise<{ tenantId: string; uploadId: string }[]>   // also deletes refusals older than 30 days
receivingUploads(client): Promise<{ tenantId: string; uploadId: string | null }[]>            // every tenant; null when none
abandonedCaptures(client, since: Date): Promise<{ tenantId: string; objectKey: string }[]>
```

`certificateList` and `openDedicatedClient` are imported from `@humanagi/db`; nothing is re-exported. Tests that a stale stream token is refused cover the four entry points that take a `streamId`: `recordChunk`, `commitCaptureFile`, `resetUpload`, `acceptManifest`.

### Phase P1 — Contracts, schemas and documents

No new service runs yet; every later phase builds against these contracts.

**Protocol**

*   **Modify** `packages/proto/humanagi/robot/v1/ingest.proto`: reasons 8 `MANIFEST_INVALID`, 9 `MANIFEST_CONFLICT`, 10 `NOT_LISTED`, 11 `SENSOR_NOT_ATTACHED`; the comments listed in §4.6; `data`'s "1 MB by default" → "up to 1 MiB".
*   **Modify** `packages/proto/src/examples.ts`: a separate `CHUNK_ACK_REASON_EXAMPLES` list, one `ChunkAck` per new reason (`EXAMPLES` stays one per message, as `roundtrip.test.ts:21-23` requires).
*   **Modify** `packages/proto/src/roundtrip.test.ts`: each of the four new enum values round-trips by name and number (the compatibility test). No new binary fixtures.
*   **Modify** `packages/proto/python/tests/test_roundtrip.py`: the same four values by name (the `proto-python` CI job).
*   **Modify** `packages/proto/README.md` "Uploads": manifest first, the `manifest.` prefix and unique suffix, chunk sizes, `file_sha256` on any chunk, resume, the stream token, §4.6's table and its clearing sentence.
*   Generated code (`packages/proto/gen/`, `packages/proto/python/src/`) is git-ignored and regenerated by `buf generate`; nothing is committed there.

**Manifest schema**

*   **Create** `packages/shared/src/manifest/run-manifest.schema.json`: §2's schema, `$id` `humanagi.run-manifest.v1`, with `pattern`s for UUIDs and timestamps (no `format`, as F-11's schemas).
*   **Create** `packages/shared/src/manifest/index.ts`: the Contracts' `validateManifest`, `compareManifest` and types.
*   **Create** `packages/shared/src/manifest/manifest.test.ts`, grouped by theme:
    *   schema: `FileId` grammar, lower-case `run_id`, `skip_id`, unknown fields refused;
    *   code checks: the 2 KiB metadata limit, duplicate identities;
    *   comparison, in §2's row order: duplicate and late subset (row 1, including a repeated identical `lost` entry); each conflict case of row 2 (`lost` for an unknown, verified or same-manifest file; additions after `final`; an omitted entry); row 3, the 1,000-file-entry run limit (`too_large`); append and `final`.
*   **Create** in `packages/shared/src/manifest/fixtures/synthetic/`, each with a synthetic header: `valid-first.json`, `valid-append.json`, `valid-final.json`, `conflict-changed.json`, `conflict-lost-verified.json`, `too-large.json` (1,001 file entries), `invalid-metadata.json`; and **Create** `README.md` there listing them.
*   **Modify** `packages/shared/package.json`: export `./manifest`; dependency `ajv` (catalog).
*   **Create** `packages/shared/src/files.ts`: `SIGNED_LINK_TTL_S = 300`, exported as the browser-safe subpath `@humanagi/shared/files` (**Modify** `packages/shared/package.json`), shared by `api`'s signer and the console; `src/index.ts` is not touched, so the console never pulls in the logger.

**Live event**

*   **Modify** `packages/shared/src/live/schema.ts`: `Type.Literal("robot.captures.changed")` in the union, and a "needs robotId" check like `robot.sensors.changed`'s. Channel: the robot family channel; no `TYPE_CHANNELS` entry.
*   **Modify** `packages/shared/src/live/events.ts`: add the type to `LIVE_EVENT_TYPES`.
*   **Modify** `packages/shared/src/live/schema.test.ts`: a `robot.captures.changed` case (needs `robotId`), beside the `robot.sensors.changed` one.
*   **Modify** `packages/shared/src/live/schema/live-event.schema.json`: regenerated with `UPDATE_SCHEMAS=1 pnpm --filter @humanagi/shared test`, never edited by hand.

**Descriptor and F-11's compatibility rule (RD9)**

*   **Modify** `packages/sensor-schema/src/compat.ts`: in `minorViolations`, a new `unconfirmed` pointer is allowed when it addresses an element that the newer version adds (an output, action or parameter absent from the older one).
*   **Modify** `packages/sensor-schema/src/compat.test.ts`: an added output marked unconfirmed is minor; an existing element newly marked unconfirmed is still `needs-major`.
*   **Create** a synthetic compatibility case in `packages/sensor-schema/fixtures/synthetic/`: `added-unconfirmed-output.stored.yaml`, `added-unconfirmed-output.incoming.yaml`, `added-unconfirmed-output.expected.json` (`synthetic.*` IDs, per the folder's README), and **Modify** its `README.md`. No copy of a real descriptor.
*   **Modify** `packages/sensor-schema/descriptors/luxonis.oak-camera.yaml`: version 1.1; output `image` (`dataKind: image`, `viewer: image`, `format: jpeg`, cardinality 0..null), `/outputs/1` in `unconfirmed`, `docs/inputs/sensors/visual-samples/SOURCE.md` in `source`.
*   **Modify** `packages/sensor-schema/src/descriptors.test.ts`: the 1.1 descriptor's full `toEqual`, including `/outputs/1` in the `unconfirmed` assertion.
*   **Modify** `packages/sensor-schema/README.md` and `docs/designs/F-11-sensor-registry.md` (a dated note): the rule change.
*   Existing dev databases get 1.1 by re-running `pnpm catalogue:import`.

**Inputs** — decision (author, 2026-12-19): only two images from the sample set are committed.

*   **Modify** `.gitignore`: the uncommitted line `samples*` becomes `/samples*`, so it ignores only the local sample set at the repository root, not `docs/inputs/sensors/*/samples/` (RD11); add `services/ingest/.certs/`.

*   **Create** `docs/inputs/sensors/visual-samples/samples/visual-landscape.jpg` (from the repository root's `samples/images/vanes_manometra_aerofylakio.jpeg`, 1000×750) and `visual-portrait.jpg` (from `samples/images/vanes_antlia_ygrou_mt.jpeg`, 960×1280). Viewed in full by Claude (the design's drafting agent) on 2026-12-19; neither shows a person, a face or readable personal data. The author re-checks both and says so in the P1 commit message.
*   **Create** `docs/inputs/sensors/visual-samples/SOURCE.md`: the set (23 JPEGs, 22 distinct, from one robot camera at one customer site; model unconfirmed, the Luxonis OAK-D or the robot's built-in camera; resized and stripped of metadata before delivery; file names are the site's asset names); the set stays local in the git-ignored `samples/images/` at the repository root; the two committed files, their source names and the check above.
*   **Modify** `docs/inputs/README.md` (input 6: "partly present: visual images, two committed in `sensors/visual-samples/samples/`") and `docs/inputs/sensors/SOURCE.md` (a row for `visual-samples/`).

**Decision records** — one entry per file:

*   **Create** `docs/adr/0046-ready-for-analysis-rows.md`: §13, from `docs/adr/template.md`, status Accepted, "Amends ADR-0010".
*   **Modify** `docs/adr/0005-chunked-upload-integrity-chain.md`: amendment: full read-back with re-hash; the manifest is a file on `Ingest.Upload`, sent first, append-only; the run checksum is the final manifest's SHA-256; any chunk of a verified file is answered VERIFIED; ready rows per ADR-0046.
*   **Modify** `docs/adr/0010-job-queue-pg-boss.md`: amendment note → ADR-0046.
*   **Modify** `docs/adr/0015-sensor-descriptors.md`: an amendment item, a minor version may mark as unconfirmed an element it adds (RD9).
*   **Modify** `docs/adr/0030-tls-on-internal-hops.md`: Nginx becomes an object-storage client for `/files/` (TLS 1.3 only); `api` is no longer one.
*   **Modify** `docs/adr/0037-database-roles-and-tenant-context.md`: the `ingest` roles; `humanagi_ingest_rw` on the policies of `robots`, `sensor_attachments`, `sensor_platform_assignments`; the four definer functions (§6) and the retirement trigger.
*   **Modify** `docs/adr/0041-robot-protocol-v1-and-robot-side-shim.md`: reasons 8–11 and the manifest schema join the freeze.
*   **Modify** `docs/adr/0042-robot-hostname-and-pinned-enrollment.md`: `ingest` on port 8444 of the robot hostname.
*   **Modify** `docs/adr/0043-robot-identity-package.md`: the certificate cache and peer identity move into the package, with an event-prefix option.
*   **Modify** `docs/adr/0044-shared-database-package.md`: `ingest`'s entry points are named exempt writes.
*   **Modify** `docs/adr/0045-robot-link-database-outage.md`: `ingest` fails closed.
*   **Modify** `docs/adr/README.md`: list ADR-0046.

**Documents**

*   **Modify** `CLAUDE.md`: every row of "Departures from the architecture" whose passage is in CLAUDE.md (rule 11, §3's `ingest` row, §11's chunk size, integrity-chain and manifest sentences, §15's tree and pg-boss sentence), and the ADR list line (ADR-0046 written in F-12; ADR-0015 amended in F-12).
*   **Modify** `docs/architecture/architecture-design.md`: the matching passages of the same table. The architecture document's master copy on claude.ai (outside the repository) needs the same edit; listed in the PR description.
*   **Modify** `docs/design-system/components/CaptureCard.md`, rewritten for F-12: no SeverityBadge until F-20/F-22 produce results; "Not analysed yet" replaces "Waiting for analysis" until analysis exists; a props section and a keyboard section (`docs/design-system/CONTRIBUTING.md` item 2). No new colour pair arises, so `packages/design-system/test/contrast-pairs.ts` is unchanged. The design system's claude.ai master copy needs the same edit; listed in the PR description.
*   **Modify** `docs/designs/RFC-F-12-upload-integrity.md`: change its header line to cite review decisions RD1–RD11.
*   **Modify** `docs/backlog.md`, one change per item:
    *   F-12: the rows of "Departures from the backlog";
    *   F-13: add "decide how map uploads reach `ingest`";
    *   F-15: add "resolve `captures.poi_ref`";
    *   F-18: add "close a run", "create the run before the robot's first manifest", and "raise the 1,000-entry limit or support a mission spanning several runs";
    *   F-20: add "relays `analysis_ready` (ADR-0046), backfill, correlation ID in the job payload, thumbnails";
    *   F-25 and F-26: add "trigger 'run uploaded' on `all_accounted_for`; a mission may complete as several runs";
    *   F-29: add per-service object-store keys and "object store on its own filesystem";
    *   F-30: add presigned GET through a proxy, streaming PUT, users and policies, crash durability, aborted-PUT atomicity, the ADR-0005 load test, configurable bucket and upstream;
    *   F-34: add the F-11 notes (legacy `sensor_type`, thermal sidecar, sidecar serial), the `StateSnapshot` backlog field, 72-hour copies after VERIFIED, sensor serials in `metadata`, §4.6, behaviour at the 1,000-entry limit, delta manifests;
    *   F-42: add dependency on F-34;
    *   a new item after F-30, F-44 "Storage quotas and retention" (NFR-06).
*   **Modify** `tools/doc-drift-allowlist.json` only if the drift checker flags an intended difference.

**Checks**: `buf lint`, `buf breaking`, `pnpm check:live`, the `proto-python` job's tests.

### Phase P2 — Database, shared database package and identity

**Environment** (so `pnpm dev` and `pnpm test:db` keep working from this phase on)

*   **Modify** `deploy/compose/.env.example`: `INGEST_DB_PASSWORD=` with the `# secret` marker (then `dev-secrets.sh` generates it, with no change to that script).
*   **Modify** `deploy/compose/docker-compose.yml`: `INGEST_DB_PASSWORD` in the `db-provision` and `api-test` environments.
*   **Modify** `deploy/compose/postgres/provision-roles.sql`: `\getenv ingest_password INGEST_DB_PASSWORD`, its `\if` check, `ALTER ROLE humanagi_ingest LOGIN PASSWORD :'ingest_password';`, and the `\echo` line.

**Migrations** (dbmate; an empty `-- migrate:down` section, as every migration has; `pnpm check:migrations`, `pnpm check:audit-migrations`)

*   **Create** `db/migrations/20261223100000_ingest_roles.sql`, following `20261220100000_robot_link_core.sql:13-36`:
    *   creates `humanagi_ingest_rw` and `humanagi_ingest` (both NOLOGIN; `db-provision` later gives `humanagi_ingest` LOGIN and its password);
    *   `GRANT humanagi_robot_gateway TO humanagi_ingest WITH INHERIT TRUE, SET FALSE`;
    *   `GRANT humanagi_ingest_rw TO humanagi_ingest WITH INHERIT FALSE, SET TRUE`;
    *   `ALTER ROLE humanagi_ingest SET search_path = app, public`, `statement_timeout = '30s'`, `idle_in_transaction_session_timeout = '60s'`;
    *   `GRANT USAGE ON SCHEMA app` to both; `EXECUTE` on `app.current_tenant()` to `humanagi_ingest_rw`; `EXECUTE` on `app.robot_link_certificates()` to `humanagi_ingest`.
*   **Create** `db/migrations/20261223100100_uploads.sql`:
    *   the eight §5 tables, column by column (below), forced RLS, `tenant_isolation` policies `TO humanagi_ingest_rw, humanagi_tenant_rw, humanagi_owner`;
    *   `ALTER POLICY tenant_isolation ON app.robots` (and on `app.sensor_attachments`, `app.sensor_platform_assignments`) `TO humanagi_tenant_rw, humanagi_owner, humanagi_ingest_rw`;
    *   grants: `humanagi_ingest_rw` SELECT, INSERT, UPDATE on the eight tables, DELETE on `upload_chunks` and `upload_refusals`, SELECT on `robots`, `sensor_attachments`, `sensor_platform_assignments`, `sensor_descriptors`; `humanagi_tenant_rw` SELECT on the eight tables;
    *   trigger function `app.uploads_immutable()` with triggers on `run_manifests`, `captures` and `analysis_ready` (§5);
    *   trigger function `app.mission_runs_abandon_on_retire()` (SECURITY DEFINER, `search_path` pinned) and trigger `mission_runs_abandon_on_robot_retire` AFTER UPDATE OF `retired_at` ON `app.robots`;
    *   definer functions `app.ingest_sweep_stale(interval)`, `app.ingest_receiving_uploads()`, `app.ingest_abandoned_captures(timestamptz)`, each iterating every tenant as `app.robot_link_reset_presence()` does, `EXECUTE` to `humanagi_ingest` only.

Columns: all `NOT NULL` unless marked null; `tenant_id uuid` first. Every table with an `id` has `PRIMARY KEY (id)` and `UNIQUE (tenant_id, id)` (for composite foreign keys); `run_skips` also has `UNIQUE (tenant_id, run_id, skip_id)`. Timestamp columns are `timestamptz`; `created_at`, `accepted_at`, `listed_at`, `started_at`, `received_at`, `first_at` and `ready_at` default to `now()`; `last_chunk_at` and `last_at` default to `now()` and are set again on each update.

| Table | Columns |
| --- | --- |
| `mission_runs` | `id uuid DEFAULT gen_random_uuid()`, `site_id uuid` (FK sites), `robot_id uuid` (FK robots), `robot_run_id uuid`, `origin text CHECK (origin = 'robot')`, `kind text CHECK (kind = 'inspection')`, `assignment_id uuid` (FK sensor_platform_assignments), `kit_changed boolean DEFAULT false`, `data_status text CHECK IN ('awaiting_files','all_accounted_for','abandoned') DEFAULT 'awaiting_files'`, `final_manifest_sha256 bytea` null, `next_seq integer DEFAULT 1`, `created_at`, `ended_at` null |
| `run_manifests` | `id uuid`, `run_id uuid` (FK), `seq integer`, `file_id text`, `sha256 bytea`, `size integer`, `object_key text`, `entry_count integer`, `final boolean`, `accepted_at`, `correlation_id text` |
| `captures` | `id uuid`, `run_id uuid` (FK), `robot_id uuid` (FK), `file_id text`, `poi_ref text` null, `task_ref text` null, `slot text`, `output text`, `assignment_id uuid` (FK), `descriptor_id text`, `descriptor_version text`, `data_kind text`, `content_type text`, `captured_at timestamptz`, `pose jsonb` null, `metadata jsonb DEFAULT '{}'`, `size bigint`, `sha256 bytea`, `state text CHECK IN ('listed','verified','lost') DEFAULT 'listed'`, `lost_reason text` null, `listed_at`, `verified_at` null, `object_key text`, `manifest_id uuid` (FK run_manifests), `correlation_id text` |
| `run_skips` | `id uuid`, `run_id uuid` (FK), `skip_id text`, `poi_ref`, `task_ref`, `slot` (text, null), `reason text`, `manifest_id uuid` (FK) |
| `upload_files` | `id uuid`, `robot_id uuid` (FK), `robot_run_id uuid`, `file_id text`, `kind text CHECK IN ('manifest','capture')`, `run_id uuid` (FK) null, `next_index integer DEFAULT 0`, `bytes_received bigint DEFAULT 0`, `state text CHECK IN ('receiving','verified') DEFAULT 'receiving'`, `stream_id uuid`, `started_at`, `last_chunk_at`, `verified_at` null, `correlation_id text` |
| `upload_chunks` | `upload_file_id uuid` (FK), `index integer`, `sha256 bytea`, `size integer`, `received_at`; PK `(tenant_id, upload_file_id, index)` |
| `upload_refusals` | `robot_id uuid` (FK), `robot_run_id text CHECK (octet_length(robot_run_id) <= 64)` (so a non-UUID `run_id` can be recorded), `file_id text`, `reason text`, `run_id uuid` (FK) null, `count integer DEFAULT 1`, `first_at`, `last_at`; PK `(tenant_id, robot_id, robot_run_id, file_id, reason)` |
| `analysis_ready` | `capture_id uuid` (FK), `run_id uuid` (FK), `correlation_id text`, `ready_at`, `relayed_at` null; PK `(tenant_id, capture_id)` |

Unique keys, checks and indexes as §5 lists.

**`@humanagi/db`**

*   **Create** `packages/db/src/ingest.ts`: the Contracts' entry points.
*   **Create** `packages/db/src/ingest.test.ts`: argument and error mapping with a fake client; every entry point returns `superseded` when the stream token doesn't match.
*   **Modify** `packages/db/src/index.ts`: export `./ingest`.
*   **Modify** `eslint.config.js` (same entry as below): add `packages/shared/src/files.ts` to the browser-safe files list.
*   **Modify** `eslint.config.js`: `packages/db/src/ingest.ts` joins the files allowed to use `auditExempt` and audit SQL; a new block for `services/ingest/**/*.ts` bans both (`AUDIT_SQL_LITERAL`, `AUDIT_EXEMPT`), as for `services/robot-link/**`.

**Certificate cache and peer identity**

*   **Move** `services/robot-link/src/certs/cache.ts` and `cache.test.ts` → `packages/robot-identity/src/cache.ts` and `cache.test.ts`; the only change is an `eventPrefix` option (default `robot_link`), with a test for `ingest`.
*   **Move** `services/robot-link/src/certs/identity.ts` → `packages/robot-identity/src/peer.ts`; its import of `@humanagi/robot-identity` becomes `./identity.js`.
*   **Create** `packages/robot-identity/src/peer.test.ts`: the same cases as robot-link's `identity.test.ts`, built on `@humanagi/robot-identity/testing` (its CA and CSR helpers), not on robot-link's test helpers.
*   **Delete** `services/robot-link/src/certs/identity.test.ts` (replaced by `peer.test.ts`); the folder is then empty.
*   **Modify** the robot-link files that import them — `src/connection.ts`, `src/main.ts`, `src/ready.ts`, `src/ready.test.ts`, `src/server.ts`, `src/server.test.ts` — and `packages/robot-identity/package.json` (exports `./cache`, `./peer`; dependency `@humanagi/shared`).
*   robot-link's remaining tests pass with only their import paths changed; `pnpm test:link` passes.

**Database tests** (`pnpm test:db`)

*   **Modify** `services/api/test/db/support/connections.ts`: `humanagi_ingest` in `TestRole`, `INGEST_DB_PASSWORD` in `PASSWORD_VARIABLE`.
*   **Modify** `services/api/test/db/catalog.int.test.ts`: an `INGEST_TABLES` constant and the expected policy role lists (including the three altered policies); both roles in `RUNTIME_ROLES` and the expected roles; membership options for `humanagi_ingest`; definer entries for the three definer functions (`ingest_sweep_stale`, `ingest_receiving_uploads`, `ingest_abandoned_captures`) and the trigger function `mission_runs_abandon_on_retire`; the `robot_link_certificates` grantee list gains `humanagi_ingest`; the F-07 and F-11 exact-grant tests gain `humanagi_ingest_rw:SELECT` on `robots`, `sensor_descriptors`, `sensor_platform_assignments` and `sensor_attachments`.
*   **Modify** `services/api/test/db/cross-tenant.int.test.ts`: row builders for the eight tables; `KEY` entries for `upload_chunks` and `analysis_ready`; `NO_UPDATE` and `NO_DELETE` entries for all eight (the API role only reads them).
*   **Modify** `services/api/test/db/fixtures/synthetic/tenants.ts`: `seedUploads(superuser, seed)` seeding all eight tables for both tenants.
*   **Modify** `services/api/test/db/fail-closed.int.test.ts`: `humanagi_ingest` gets SQLSTATE 42501 on direct access to any tenant table; `humanagi_ingest_rw` without a tenant raises `humanagi:tenant-context`.
*   **Create** `services/api/test/db/uploads.int.test.ts`, reusing `seedKit`, `assignKit` and `attachKit` from `services/api/test/db/support/sensors.ts`:
    *   RLS: tenant A's `ingest` role can't read or write tenant B's rows and reads its own robots and kits; the API role reads its own only;
    *   manifests: every §2 outcome through `acceptManifest`; the kit bound at the first manifest, no kit, unknown slot or output, a kit detached afterwards still resolving, `kit_changed`; concurrent first manifests create one run;
    *   concurrency: two files of one run committed at once leave it `all_accounted_for`; a stale stream token is refused by every write;
    *   transactions: `commitCaptureFile` writes the capture, the ready row and the status together (a forced failure leaves none); `all_accounted_for` with `lost` entries; retirement abandons open runs and `abandonedCaptures` returns their keys;
    *   refusals: run-less refusals recorded with a text `run_id`; the clearing rule of §4.6; expiry after 30 days through `sweepStale`;
    *   the immutability trigger.

**Checks**: `pnpm test:db`, `pnpm test:link`, `pnpm check:migrations`, `pnpm check:audit-migrations`.

### Phase P3 — Simulator upload client

The client exists before the service, so P4's integration tests can use it.

*   **Modify** `packages/robot-sim/package.json`: dependency `@humanagi/shared`.
*   **Create** `packages/robot-sim/src/upload.ts` and `upload.test.ts`: the client of §11 on the robot's credentials (port 8444); sends `file_sha256` and `file_size` on its first and last chunks; resumes from `OUT_OF_ORDER`'s index; deletes a file only on VERIFIED; follows §4.6 per reason; stores files through an injected store (memory in tests, a folder for the CLI).
*   **Create** `packages/robot-sim/src/manifest.ts` and `manifest.test.ts`: append-only manifests with `@humanagi/shared/manifest`, named by their SHA-256, the newest unsent one sent before any file it lists.
*   **Modify** `packages/robot-sim/src/script.ts` and `script.test.ts`: scene-script steps, kebab-case like the existing ones: `capture` (poi, task, slot, output, fixture), `skip` (skip-id, poi, reason), `lose` (file, reason), `finish`, and fault steps `drop-after-chunk`, `corrupt-chunk`, `wrong-file-hash`, `unknown-slot`, `parallel-stream`, `swap-kit`. `scenario.ts`, `fixtures/scenario.schema.json` and `fixtures/synthetic/` (the shim conformance set) are not touched.
*   **Modify** `packages/robot-sim/src/index.ts`: export the upload client and the manifest builder.
*   **Modify** `packages/robot-sim/src/cli.ts`, `packages/robot-sim/src/fleet.ts` and their tests: `--ingest host:port`, `--uploads` (off by default). The simulator captures from slot `visual` with output `image`.
*   **Create** `packages/robot-sim/src/testing/ingest.ts`: a fake `Ingest` server implementing §4's answers, for unit tests; **Modify** `packages/robot-sim/src/testing/index.ts` to export it.
*   Fixture images are read from `docs/inputs/sensors/visual-samples/samples/` by path; the CLI copies each into a per-robot temporary folder before uploading it, so VERIFIED never deletes a committed file. The ingest stack tests use the synthetic payloads below, not the images (the test image has no `docs/`).
*   **Create** `packages/robot-sim/fixtures/synthetic/payloads.ts` (synthetic header): deterministic payloads of 1 byte, 1 MiB, 1 MiB + 1 and 20 MiB, and a small synthetic JPEG-typed payload; **Modify** `packages/robot-sim/fixtures/synthetic/README.md` to list it.
*   **Modify** `deploy/compose/scripts/dev-fleet.sh`: strip `--uploads` before calling `services/api/scripts/dev-fleet.ts` (its strict parser refuses unknown options); read `INGEST_PORT` from `.env` the way `ROBOT_LINK_PORT` is read; pass `--uploads --ingest localhost:$ingest_port` to the simulator. Only robots with a kit upload — with `dev-fleet.ts`'s existing `--kits` and scene behaviour, every A2-W robot but the last — and the scene gains one `capture` per POI.

**Checks**: `pnpm test` (robot-sim, against the fake server; `shim-conformance.test.ts` unchanged).

### Phase P4 — The `ingest` service

**Source**

*   **Modify** `services/ingest/package.json`: `main` and `exports` → `./src/main.ts`; `files: ["src", "!src/**/*.test.ts", "healthcheck.mjs"]`; dependencies `@grpc/grpc-js`, `@humanagi/db`, `@humanagi/proto`, `@humanagi/robot-identity`, `@humanagi/shared`, `@aws-sdk/client-s3`, `tsx` (runtime, as robot-link); dev dependency `@humanagi/robot-sim`. **Modify** `services/api/package.json`: `@aws-sdk/client-s3` (the stack tests inspect object storage).
*   **Modify** `services/ingest/tsconfig.json` as robot-link's; **Create** `services/ingest/vitest.config.ts` (unit tests only; global setup `test/setup/certs.ts`).
*   **Modify** `pnpm-workspace.yaml`: catalog entries for `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`, one exact version for both (the current v3 release at P4's commit, recorded in the build notes).
*   **Delete** `services/ingest/src/index.ts` and `services/ingest/src/index.test.ts`.
*   **Create** `services/ingest/src/config.ts` and `config.test.ts`, like `services/robot-link/src/config.ts`: `DB_*`, `TLS_DIR` (the internal CA is read from it, as robot-link does), `LISTEN_PORT` (8444), `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `INGEST_MAX_FILE_BYTES` (2 GiB), `INGEST_SWEEP_INTERVAL_S` (600), `INGEST_STAGING_IDLE_S` (86 400), `INGEST_ORPHAN_GRACE_S` (3 600), and the test hooks `INGEST_TEST_HOOKS`, `INGEST_FAULT_FILE` (below). The test asserts that neither `S3_SECRET_KEY` nor `DB_PASSWORD` appears in logs from config loading, including its error paths.
*   **Create** `services/ingest/src/server.ts` and `server.test.ts`: TLS 1.3 only, client certificate required against the robot CA (`linkServerCredentials`), keepalive from `LINK_KEEPALIVE` (`@humanagi/robot-identity/tls`); one `Upload` handler per stream; `x-correlation-id` from metadata; close codes `UNAVAILABLE` (cache stale or outage), `UNAUTHENTICATED` (certificate not current, matching robot-link), `ABORTED` (superseded); a per-stream timer at the certificate's `notAfter`.
*   **Create** `services/ingest/src/upload.ts` and `upload.test.ts`: §4's state machine. Storage and database are injected; one test per crash point of Goal 1 (after staging, after read-back, after commit) and per reject reason.
*   **Create** `services/ingest/src/manifest.ts` and `manifest.test.ts`: §4.5, through `validateManifest` and `acceptManifest`.
*   **Create** `services/ingest/src/storage.ts` and `storage.test.ts`: `@aws-sdk/client-s3`, path-style, region `us-east-1`, `requestChecksumCalculation` and `responseChecksumValidation` both `"WHEN_REQUIRED"` (so no checksum trailers or query parameters reach RustFS), TLS 1.3 minimum and the CA through an `https.Agent` in the client's request handler; the assembly PUT sets `ContentLength`; put a staging chunk, assemble with a running SHA-256 while checking each chunk against `storedChunks`, full read-back, list and delete prefixes, delete an object, ensure the bucket. Only standard S3 calls (rule 10). A negative test against a TLS 1.2-only server.
*   **Create** `services/ingest/src/sweeper.ts` and `sweeper.test.ts`: every `INGEST_SWEEP_INTERVAL_S`, on a dedicated connection: `sweepStale`, the orphan pass of §6 with `INGEST_ORPHAN_GRACE_S`, and `abandonedCaptures` since the last pass (24 h back after a restart).
*   **Create** `services/ingest/src/fault.ts` and `fault.test.ts`: active only when `INGEST_TEST_HOOKS=1`; at each fault point (`exit-after-staging`, `exit-after-readback`, `exit-after-commit`) it reads the file named by `INGEST_FAULT_FILE` and exits if the file names that point. Only `docker-compose.dev.yml` sets these, so installs never have the hook.
*   **Create** `services/ingest/src/stats.ts`, `ready.ts`, `main.ts` and their tests, patterned on `services/robot-link/src/stats.ts`, `ready.ts`, `main.ts`. `main.ts` builds `CertificateCache` with `staleMs: 60_000`, `ceilingMs: 60_000`, `eventPrefix: "ingest"`, and a `PgLiveBus` listening on the robot family channel for `robot.certificate.changed`.
*   **Create** `services/ingest/healthcheck.mjs` (reads the readiness file, which is not ready while the cache is empty or stale or the bucket check fails — unlike robot-link's, which serves while stale) and `services/ingest/Dockerfile` (as `services/robot-link/Dockerfile`: multi-stage, non-root, pinned base image, `node --import tsx`).
*   **Create** `services/ingest/test/setup/certs.ts`: host-side global setup for the unit tests' real mTLS, as `services/robot-link/test/setup/certs.ts`, writing into `services/ingest/.certs/` (git-ignored in P1).

**Integration tests** (in the api test image, like `link-test`; api already depends on `@humanagi/robot-sim`)

*   **Create** `services/api/test/ingest/support.ts`: robot certificates from the `api-robot-ca` mount and the signer core, as `services/api/test/link/support.ts`; a fault helper that writes the fault point into the shared `ingest-fault` volume, waits for `ingest` to exit and restart (`restart: unless-stopped`), and clears the file; synthetic payloads from `@humanagi/robot-sim`'s fixtures.
*   **Create** `services/api/test/ingest/upload.ingest.test.ts`, grouped:
    *   journeys: CUJ 1 to CUJ 5 with the simulator's client and synthetic payloads;
    *   resume and restarts: a drop at each chunk; a superseding stream; each fault point, then the restart, then the robot completes — the robot never deletes a file the platform doesn't hold (Goal 1);
    *   corruption: a byte flipped in a staging object resets the file and the re-sent file verifies; a failed assembly leaves no `raw/` object; a superseded stream deletes nothing;
    *   answers: verified files answered VERIFIED with a matching and a differing hash (RD7); `TOO_LARGE`; an old manifest arriving late; a refused manifest leaves no object.
*   **Create** `services/api/test/ingest/certs.ingest.test.ts`: revocation closes an open stream with `UNAUTHENTICATED` within 60 s; a non-current certificate is closed at connection; with PostgreSQL stopped, streams close with `UNAVAILABLE` within 60 s and uploads succeed after it restarts.
*   **Create** `services/api/test/ingest/sweep.ingest.test.ts`: with `INGEST_SWEEP_INTERVAL_S=2`, `INGEST_STAGING_IDLE_S=5`, `INGEST_ORPHAN_GRACE_S=5`, an idle upload is reset and its staging deleted; an orphan prefix older than the grace is deleted, a newer one kept; an abandoned run's listed objects are deleted.
*   **Create** `services/api/vitest.ingest.config.ts`; **Modify** `services/api/package.json`: script `test:ingest`.
*   **Modify** `services/api/Dockerfile`: target `ingest-test`, a copy of `link-test` (docker-cli; CMD `pnpm --filter @humanagi/api run test:ingest`).

**Deployment**

*   **Modify** `deploy/compose/docker-compose.yml`:
    *   service `ingest`: build `services/ingest/Dockerfile`; networks `internal`, `robot-edge`; port `${INGEST_BIND:-127.0.0.1}:${INGEST_PORT:-9444}:8444`; env `NODE_ENV: production`, `LOG_LEVEL: info`, `LISTEN_PORT: "8444"`, `INGEST_MAX_FILE_BYTES: ${INGEST_MAX_FILE_BYTES:-2147483648}`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER: humanagi_ingest`, `DB_PASSWORD: ${INGEST_DB_PASSWORD:?…}`, `TLS_DIR`, `S3_ENDPOINT: https://objectstore:9000`, `S3_BUCKET: humanagi`, `S3_ACCESS_KEY: ${RUSTFS_ACCESS_KEY:?…}`, `S3_SECRET_KEY: ${RUSTFS_SECRET_KEY:?…}`; volume `./certs/ingest`; health check; `depends_on` postgres and objectstore healthy;
    *   service `ingest-test`: profile `tools`; target `ingest-test`; `depends_on` postgres, objectstore and ingest healthy; env as `robot-link-test` plus `INGEST_TARGET: ingest:8444`, `INGEST_DB_PASSWORD`, the `S3_*` mapping, `INGEST_FAULT_FILE`; volumes `./certs/ingest-test`, `./certs/api-robot-ca`, `ingest-fault:/run/ingest-fault`, the Docker socket; networks `internal`, `robot-edge`.
*   **Modify** `deploy/compose/docker-compose.dev.yml`: `ingest` with `tsx watch` and the source and package mounts robot-link's dev override has; `NODE_ENV: development`, `INGEST_TEST_HOOKS: "1"`, `INGEST_FAULT_FILE: /run/ingest-fault/point`, the sweep timings of `sweep.ingest.test.ts`, and the named volume `ingest-fault` mounted at `/run/ingest-fault`.
*   **Modify** `deploy/compose/scripts/dev-robot-ca.sh`: subcommand `ingest <robot hostname>` writing `certs/ingest/robot-server.pem`, `robot-server.key` and `robot-chain.pem` (the server profile already includes `DNS:ingest`).
*   **Modify** `deploy/compose/scripts/dev.sh`: call `dev-robot-ca.sh ingest "$robot_hostname"`; add `ingest` to the build list.
*   **Modify** `deploy/compose/scripts/dev-certs.sh`: `ingest` and `ingest-test` join the client loop (CA only).
*   **Modify** `deploy/compose/.env.example`: `INGEST_PORT`, `INGEST_BIND`, `INGEST_MAX_FILE_BYTES`.
*   **Modify** `deploy/compose/scripts/wait-healthy.sh`: wait for `ingest`.
*   **Modify** `deploy/compose/scripts/check-isolation.sh`: the `ingest` probes of §12.
*   **Modify** `package.json`: script `test:ingest` (build and run `ingest-test`, as `test:link`).
*   **Modify** `.github/workflows/ci.yml`: the `robot-link-stack` job runs `pnpm test:ingest` after `pnpm test:link`; its `timeout-minutes` goes from 25 to 40.

**Checks**: `pnpm test:ingest`, `pnpm test:link`, `pnpm check:workspaces`, `check-isolation.sh` in `pnpm dev`.

### Phase P5 — `api`, Nginx, design system and console

**`api`**

*   **Modify** `services/api/package.json`: `@aws-sdk/s3-request-presigner` (`@aws-sdk/client-s3` was added in P4).
*   **Create** `services/api/src/storage/sign.ts` and `sign.test.ts`: SigV4 presigned GET for `https://objectstore:9000/humanagi/{key}` (region `us-east-1`, checksum settings as `ingest`'s), `response-content-type` and, for non-images, `response-content-disposition=attachment`; expiry `SIGNED_LINK_TTL_S`; returns `/files/humanagi/{key}?…`. The test injects a request handler that throws, so any connection attempt fails it.
*   **Create** `services/api/src/db/captures.ts`: the two read queries, under `humanagi_tenant_rw`.
*   **Create** `services/api/src/routes/captures.ts` and `captures.test.ts`: `GET /v1/sites/{siteId}/robots/{robotId}/captures?limit=&cursor=` (`limit` default 6, max 100; cursor from `routes/cursor.ts`) and `GET /v1/sites/{siteId}/robots/{robotId}/uploads`; 404 problem+json when the robot is unknown, or when it is not at `siteId` now and has no runs there.
*   **Modify** `services/api/src/routes/robot-schemas.ts`: `CaptureItemSchema { id, runId, fileId, poi: string|null, task: string|null, slot, output, dataKind, size, verifiedAt, fileUrl }`, `CapturePageSchema { items: CaptureItemSchema[], nextCursor: string|null }`, `UploadStatusSchema { listedFiles, listedBytes, runsAwaiting, kitChanged, refusals: { runId: string|null, fileId, reason, count, lastAt }[] }`.
*   **Modify** `services/api/src/server.ts` (register the routes; an optional `objectStore` server option carries the signer settings, and when it is absent `fileUrl` is `null`, so existing test harnesses such as `usersHarness` need no change), `services/api/src/config.ts` (optional `S3_*`), `services/api/openapi/v1.json` (regenerated with `pnpm --filter @humanagi/api openapi:update`), `services/api/src/openapi.test.ts` (the new paths).
*   **Create** `services/api/test/robots/captures.int.test.ts`: cross-tenant and cross-site refusals, a robot moved between sites, every tenant role may read, the latest-first order, the backlog figure, `kitChanged`, refusals with and without a run, link expiry.
*   **Modify** `deploy/compose/docker-compose.yml`: `api` and `api-test` get the `S3_*` mapping (`RUSTFS_*`), `S3_ENDPOINT`, `S3_BUCKET`.

**Nginx**

*   **Modify** `deploy/compose/nginx/default.conf.template`, inside the existing server block:

    ```nginx
    location ~ "^/files/humanagi/t/[0-9a-f-]{36}/" {
        limit_except GET HEAD { deny all; }
        set $objectstore_upstream objectstore:9000;
        rewrite ^/files/(.*)$ /$1 break;
        proxy_pass https://$objectstore_upstream;
        proxy_set_header Host objectstore:9000;
        proxy_ssl_server_name on;
        proxy_ssl_name objectstore;
        proxy_ssl_protocols TLSv1.3;
        proxy_ssl_verify on;
        proxy_ssl_trusted_certificate /etc/humanagi/tls/ca.pem;
        proxy_buffering off;
        include /etc/nginx/humanagi/files-headers.conf;
    }
    location /files/ { return 404; }
    ```

    The existing `resolver` resolves the variable upstream at request time, so Nginx starts without `objectstore` (the image-only CI job).
*   **Create** `deploy/compose/nginx/includes/files-headers.conf`: `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: private, max-age=300`.
*   **Modify** `deploy/compose/nginx/Dockerfile` (COPY `files-headers.conf`) and `deploy/compose/docker-compose.dev.yml` (mount it for the dev Nginx).
*   **Modify** `apps/console/e2e/image/headers.spec.ts`: `/files/` paths outside `humanagi/t/<uuid>/` get 404; POST, PUT and DELETE are refused.
*   **Create** `apps/console/e2e/fleet/files.spec.ts` (stack): a signed link returns the object with the headers; unsigned and expired links fail.

**Design system** (F-01's contribution contract, `docs/design-system/CONTRIBUTING.md`)

*   **Create** `packages/design-system/src/components/CaptureCard.tsx` and `CaptureCard.stories.tsx`: §10; stories for a landscape image, a portrait image, a file download, no POI, long names; axe passes in both themes. No reserved status or severity colours.
*   **Modify** `packages/design-system/.storybook/main.ts`: a `staticDirs` entry for `docs/inputs/sensors/visual-samples/samples`, so the stories load the two JPEGs (also offline, `check:offline`).
*   **Modify** `packages/design-system/src/index.ts`: export `CaptureCard`.

**Console**

*   **Create** `apps/console/src/pages/robot/capture-api.ts` and `capture-api.test.ts`: query options for `["robot-captures", robotId]` and `["robot-uploads", robotId]`; while visible, refetch at 80 % of `SIGNED_LINK_TTL_S`.
*   **Create** `apps/console/src/pages/robot/CapturePanel.tsx` and `CapturePanel.test.tsx`: the panel, the upload line, the kit-changed notice and the refusal disclosure of §10; the empty state "No captures yet." kept.
*   **Modify** `apps/console/src/pages/robot/RobotPage.tsx`: the "Latest capture" panel becomes `CapturePanel`.
*   **Modify** `apps/console/src/pages/robot/RobotPage.test.tsx`: fake API handlers for the two endpoints; "No captures yet." appears twice while the robot has no captures (this panel and the POIs panel) and once after captures load.
*   **Create** `apps/console/src/pages/robot/fixtures/synthetic/captures.ts` (synthetic header): API responses whose images point at the two committed JPEGs.
*   **Modify** `apps/console/vitest.config.ts`: `server.fs.allow` in the `components` project includes `docs/inputs/sensors/visual-samples/samples` (that project doesn't extend `vite.config.ts`).
*   **Modify** `apps/console/e2e/fleet/support.ts`: the ingest port and a robot with a kit attached, for `captures.spec.ts`.
*   **Modify** `apps/console/src/shell/LiveProvider.tsx` and its test: handle `robot.captures.changed`; both keys join `SITE_RELOAD_KEYS`.
*   **Create** `apps/console/e2e/fleet/captures.spec.ts` (stack): a simulated robot on the host uploads a run with the two real JPEGs; the robot page shows the images within 5 s of VERIFIED; the upload line counts down to "All uploaded"; a refused file appears with its reason and clears as §4.6 says; axe passes in both themes.

**Checks**: `pnpm test:e2e`, `pnpm --filter @humanagi/console test:image`, `pnpm test:stack`, `pnpm test:db`, `check-isolation.sh`.

### Definition of done

| Goal | Test |
| --- | --- |
| 1 No silent loss | `services/api/test/ingest/upload.ingest.test.ts` (fault points); `services/ingest/src/upload.test.ts` |
| 2 Durable resume | `services/api/test/ingest/upload.ingest.test.ts` (drops, restarts; CUJ 2) |
| 3 Data file belongs to a run and sensor | `services/api/test/db/uploads.int.test.ts` (manifests) |
| 4 Stable end | `services/api/test/db/uploads.int.test.ts` (concurrency, `lost`, retirement); `services/api/test/ingest/upload.ingest.test.ts` (CUJ 5) |
| 5 Ready for analysis | `services/api/test/db/uploads.int.test.ts` (transactions) |
| 6 Refusals visible | `services/api/test/ingest/upload.ingest.test.ts` (answers); `apps/console/e2e/fleet/captures.spec.ts` |
| 7 Current certificates only | `services/api/test/ingest/certs.ingest.test.ts` |
| 8 Operators see what arrived | `apps/console/e2e/fleet/captures.spec.ts`; `services/api/test/robots/captures.int.test.ts` |
| 9 TLS 1.3 hops | `check-isolation.sh`; `services/ingest/src/storage.test.ts`; `apps/console/e2e/image/headers.spec.ts`; `apps/console/e2e/fleet/files.spec.ts` |

*   Every test above passes in CI; by hand, `pnpm dev:fleet -- --tenant "<tenant name>" --uploads` shows the uploaded images on the robot page and the upload line reaches "All uploaded".
*   `docs/backlog.md` F-12 set to `done`; this design updated with build notes for any deviation.
*   `/egm:egm-drift-report docs/designs/F-12-upload-integrity.md` run after P5 and its findings resolved (CLAUDE.md §5.1 step 7).

## Build notes

Deviations found while building, by phase. The plan above is unchanged where a note applies; the note wins.

### P1 (2026-12-19)

*   **Backlog IDs.** The design named F-28 for exports and webhooks; in the backlog those are **F-26** (push export) and **F-25** (Data API and webhooks), and F-28 is the super-admin item. References corrected here and in the backlog notes. The new storage item is **F-44**.
*   **Manifest fixtures' synthetic header.** JSON has no comments and the schema refuses unknown fields, so a `$comment` can't mark the files: `packages/shared/src/manifest/fixtures/synthetic/README.md` is their header, as for the proto fixtures. `too-large.json` isn't stored; `manifest.test.ts` builds the 1,001-entry manifest.
*   **Manifest pose** uses the robot's `Pose` vocabulary (`frame: "map"` with `x`, `y`, `heading`, `map_version`, `confidence`; `frame: "geo"` with `lat`, `lon`, `heading`, `accuracy`), as the `robot.pose` live event does.
*   **Descriptor test.** `descriptors.test.ts` checks the 1.1 `unconfirmed` list; that real 1.0 → 1.1 is a minor change was checked once against the released 1.0 (git), and the rule itself is covered by three synthetic compatibility cases (`added-unconfirmed-output`, `newly-unconfirmed-existing`, `reordered-unconfirmed-existing`). The minor-version rule matches keyed arrays on their key, so reordering an existing output never counts as adding one.
*   **Markdown and Prettier.** `*.md` is in `.prettierignore`; Markdown files are not formatted by Prettier.

### P2 (2026-12-19)

*   **`commitCaptureFile` has a third outcome, `"lost"`:** the capture was declared lost by a manifest while its file was uploading (§4.3, design-1-N5). `ingest` answers `NOT_LISTED` and drops the staging objects.
*   **`acceptManifest` also takes the manifest's `fileId`,** stored on `run_manifests`.
*   **Timestamps are compared as instants.** `captured_at` is stored as `timestamptz`, so stored and incoming file entries are compared with `captured_at` normalised to UTC milliseconds; a robot re-sending `+02:00` gets "duplicate", not a conflict.
*   **A run's slots are the kit's members.** The assignment snapshot lists only the slots a kit's units fill (F-11), so a slot of the kit type with no unit refuses with `SENSOR_NOT_ATTACHED`.
*   **The dev stack's `api` image must be rebuilt** after P1 (its `@humanagi/shared` copy predates the `./manifest` export, which the dev override's mounted `packages/db` now imports); `pnpm dev` does this.

### P3 (2026-12-19)

*   **Upload steps are scene steps only.** `parseAction` takes them only for a scene script; the dev-fleet control channel refuses them as unknown, so a typed `finish` can't silently do nothing. They act on the robot's current run, or else its newest run not yet final. Without `--ingest` they do nothing (the step counts as applied).
*   **`skip` takes `skipId`**, in the camelCase the existing step parameters use (`afterS`, `forS`), not `skip-id`.
*   **`swap-kit` takes a `slot`:** later captures name that slot. A robot can't change the platform's attachment; a platform-side kit swap mid-run (`kit_changed`) is P4's stack test.
*   **Fixture names are checked when a scene is read, files when the step runs.** `.dockerignore` keeps `docs/` out of images, and the dev-fleet container reads the scene, so a missing sample is a skipped step (logged), not a scene error.
*   **Capture file IDs** are `capture-<n>`, counted per run, so a scene's `lose` step can name one.
*   **`ManifestBuilder` validates each entry when it is added**, so an invalid entry is refused at the step and never reaches the upload worker.
*   **A `SENSOR_NOT_ATTACHED` for a data file** (not a manifest outcome in §2) is treated as for a manifest: retried after minutes.
*   **The fake server's `failNextChunk(reason, fileId?)`** answers the next chunk to be stored with a refusal; `STORAGE_ERROR` resets the file, as §4.3 does.
*   **`dev-fleet.sh` defaults `INGEST_PORT` to 9444**, the compose default of §12, until P4 adds it to `.env.example`. In the dev scene, SIM-13 (an A2-W with a kit) captures at the mission's three POIs and then finishes the run, within its existing 180 s cycle.

### P4 (2026-12-20)

*   **AWS SDK version:** `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` 3.1194.0 in the catalog. `api` has `@aws-sdk/client-s3` as a dev dependency for now (only the stack tests use it); P5 makes it a runtime dependency when `api` signs links.
*   **Assembly never throws into the S3 client.** The stack tests found that an error thrown by the assembly stream (a corrupt staging object) became an unhandled `error` event once the SDK held the stream, and crashed `ingest`. The parts generator now records a corrupt or unreadable part, aborts the PUT through an `AbortSignal`, and ends; `ingest` then resets the file and answers `STORAGE_ERROR` (§4.3). `storage.test.ts` checks that an aborted streamed PUT rejects with no unhandled error.
*   **Deletes are one `DeleteObject` per key.** `DeleteObjects` requires a checksum header; single deletes are the call every S3-compatible store implements alike. The SDK's own `x-id` query parameter is standard and stays.
*   **The stream ends after a refusal** other than `CHUNK_SHA256_MISMATCH` and `OUT_OF_ORDER` (status OK); the robot opens a new stream, as the simulator does. `ingest.stream.closed` names the reason: `done`, `superseded`, `certificate`, `outage`, `cancelled`, `error` or `shutdown`.
*   **A one-chunk data file** is checked against its claimed and listed SHA-256 before its PUT, so a refusal leaves nothing to reset.
*   **The dev override runs `ingest` without `tsx watch`:** a fault exit must end the container so Compose restarts it, and `tsx watch` outlives its child. After editing its source, `docker compose restart ingest`. The override's sweeper timings (2 s, 5 s, 5 s) apply to the whole dev stack; an empty sweep logs at debug level.
*   **"Within 60 s" for an outage** is measured as at most 62 s from the stop in `certs.ingest.test.ts`: the list goes stale 60 s after its last load, which is before the stop, and staleness is checked every second.
*   **Test structure.** `services/ingest/test/fakes.ts` holds the in-memory database and storage twins, `test/harness.ts` drives `UploadStream` for `upload.test.ts` and `manifest.test.ts`. `@humanagi/robot-sim` exports `./payloads` and `SendOptions`; the link tests' support exports `containerOf`; `seedVisualKit` moved to `services/api/test/db/support/sensors.ts`.
*   **`fail-closed.int.test.ts` seeds upload rows.** A scan of an empty table never evaluates the policy, so `app.captures` with no row cannot show that it fails closed (the hypertable note in that file says the same).
*   **Not run:** `pnpm dev:fleet -- --uploads` end to end, because the database tests empty the dev tenants; the stack tests cover the same client against the real `ingest`.

### P5 (2026-12-20)

*   **A refusal records its run when the run exists (bug found in P5).** `ingest` passes no `runId` for most refusals, so §4.6's clearing rule "when its run becomes terminal", which deletes by run, never matched them. `recordRefusal` now finds the run from the robot's own run ID when none is given; `uploads.int.test.ts` covers a refusal that clears when its run ends. The uploads read matches refusals to the site's runs by the robot's run ID as well.
*   **The uploads read counts runs awaiting files only:** `listedFiles`, `listedBytes` and `kitChanged` cover runs still `awaiting_files` (an abandoned run's files will never arrive). At most 50 refusals are listed, newest first.
*   **`CaptureItemSchema` has `contentType`,** so the console can tell an image from a download without guessing from the data kind.
*   **Times are in the browser's timezone,** with `clockTime` and the recency the rest of the robot page uses; the page does not load the site's timezone yet. The source line is "{slot} · {output}": the capture read has no sensor model name.
*   **`CaptureCard`'s file `href` is optional** (no Download link without one, for an install with no object storage); `formatBytes` (decimal units) is exported. The guideline's props table says so.
*   **Capture events are debounced per robot,** 250 ms after the last, through a second callback of `fleetRegistry`; both keys join `SITE_RELOAD_KEYS`.
*   **HEAD on a signed link is refused by object storage:** the signature covers the method, and the links are signed for GET. Nginx allows HEAD as §9 says.
*   **The expired-link check moves the link's `X-Amz-Date` back 10 minutes;** the test cannot wait out the 5-minute lifetime. Object storage refuses it.
*   **`fail-closed.int.test.ts` reseeds every table** (tenants, telemetry, kits, uploads) after the test that empties them, so every later check meets rows.
*   **`@humanagi/robot-sim` exports `ingestClient`;** the console's stack specs use it and need no protobuf dependency. `api` has `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` as runtime dependencies; the dev `api` image must be rebuilt after P5.
*   **Local stack runs** need the dev CA trusted by Chromium, as CI's NSS step does; on macOS the specs were run with a scratch config that ignores certificate errors in the browser only. CI is unchanged.
*   **The ingest stack tests wait for readiness, not only Docker's health status (CI fix).** Docker marks ingest unhealthy only after 20 failed checks (about 100 s), so after the PostgreSQL stop the status still read healthy while the certificate list was stale; on CI's slower runner the next upload came too early and got `UNAVAILABLE`, and the sweep tests after it failed the same way. `ingestHealthy` now also requires a recent readiness file that says ready, and the sweep tests check their manifests were accepted.
*   **Second CI fix.** CI's logs showed the readiness file read right after the PostgreSQL restart had been written before the list went stale (58 s after its last load), so `ingestHealthy` now accepts only a file written after it began waiting. New robots seeded while ingest's live-event listener is still reconnecting are known only at the next 30 s reload, so `seedUploadFleet` waits until ingest accepts each one (`ingestAccepts`, a probe stream answered `UNKNOWN_RUN`). `resetTenantTables` retries a TRUNCATE chosen as a deadlock's victim: the dev stack's sweeper, every 2 s, locks some of the same tables.
*   **Third CI fix.** The console's `files.spec.ts` uploaded right after registering its robot, before ingest had reloaded its certificate list on the `dev-fleet` event. Both stack specs, and the ingest stack tests, now wait with `probeIngest` (robot-sim): one manifest chunk with a wrong SHA-256, answered `CHUNK_SHA256_MISMATCH` once the robot is accepted, which ingest does not record as a refusal, so nothing appears on the robot page.

### Manual check (2026-12-21)

*   **Passed.** After `pnpm dev` (which imports the catalogue again, emptied by the database tests), `pnpm tenant:create` for a new tenant "Upload check" and the tenant admin's first sign-in, `pnpm dev:fleet -- --tenant "Upload check" --uploads` registered the fleet with SIM-13's sensor kit. SIM-13 ran its mission, captured at its three POIs and finished the run; its robot page showed the three camera images, correct, and the upload line reached "All uploaded", with no refusals.
*   **`--tenant` takes the tenant's name or ID, not its alias** (aliases live only in Keycloak). `LOCAL_SETUP.md`, the robot-sim README and the F-43 design said `--tenant <alias>` or gave an alias; they now give the name.
*   **An image capture has no separate link:** the card's image is loaded from the signed link itself. Only a `file` capture (download only) shows a Download link (§10).

### Drift report (2026-12-21)

`/egm:egm-drift-report` on this design ([`2026-12-21_DRIFT_REPORT.md`](../../2026-12-21_DRIFT_REPORT.md)) found no High finding. Fixed:

*   **A store error on the final object resets the file.** A storage error while reading back a file, or during a one-chunk file's PUT, reached the stream's generic failure and was answered `STORAGE_ERROR` at the next index with no reset, leaving the object at the capture's key. It is now reset and answered at index 0, as §4.3 says (`ingest.storage_failed`); `upload.test.ts` covers both.
*   **A duplicate manifest clears the run's manifest refusals,** as §4.5 says, and publishes `robot.captures.changed` when it cleared any.
*   **Idle uploads with no chunk recorded are swept too** (migration `20261224100000_ingest_sweep_idle.sql`). `ingest_sweep_stale` reset only uploads with `next_index > 0`, so a staged chunk 0 never recorded, or objects left after a reset whose cleanup failed, stayed for ever. The reset now also sets `last_chunk_at`, so an abandoned upload is visited once per idle period, and opening a stream counts as activity (`openUpload` sets `last_chunk_at`), so the sweeper never resets an upload a robot has just reopened. The token change on a sweep, already in the code, is now in §6.
*   **Tests the Contracts and P2 promised:** `uploads.int.test.ts` now checks that `acceptManifest` (accepted and refused manifests) and `resetUpload` refuse a stale stream token, that a forced failure in `commitCaptureFile` (its live event) leaves no capture change, ready row or status change, the duplicate-manifest clearing and the sweeper change.
*   **`check-isolation.sh` probes `/files/`** (§12): path, unsigned request, POST, and the running configuration's TLS 1.3-only, verifying upstream.
*   **The console picks image or download from `contentType`,** as the signer does (`mediaOf`, with a test).
*   **`ingest.stats` reports `staging_folders`.**
*   **Documents:** the F-11 design has the dated RD9 note; the F-20 backlog entry says it relays `analysis_ready` rows; the proto README's "Uploads" section has the clearing sentence; §1's rule-11 row, §5's trigger, §6, §7's export, §12, §14, Goal 9 and the Definition of done are corrected.

*   **`fail-closed.int.test.ts` seeds presence and commands, and checks every table has rows first** (found while running the tests). Whether a scan of an empty table evaluates the tenant policy depends on the plan: an index scan does, a sequential scan does not. `robot_presence` was never seeded there and passed only while the planner chose an index scan; with fresh statistics it chose a sequential scan and the check failed.

Accepted, already recorded in the P3 notes: only SIM-13 uploads in the dev scene, and the `skip` step's `skipId`.

Guards and log events in `ingest` that the sections above do not list:

*   A 0-byte chunk is refused `TOO_LARGE` (§4.2 says 1 byte to 1 MiB). An empty `file_id`, or one over 64 bytes, is refused `NOT_LISTED` on the first chunk. A chunk for a second file on the same stream closes it with gRPC `INVALID_ARGUMENT` ("one file per stream"). A refusal whose `run_id` or `file_id` is over 64 bytes, or whose `file_id` is empty, is answered but not recorded (the table's checks).
*   Further log events: `ingest.stream.refused`, `ingest.stream.superseded`, `ingest.stream.error`, `ingest.assembly_failed`, `ingest.manifest.invalid`, `ingest.cleanup_failed`, `ingest.refusal_not_recorded`, `ingest.sweep_failed`, `ingest.bucket_ok` and `ingest.bucket_failed`, `ingest.started` and `ingest.stopping`, `ingest.config_invalid`, `ingest.test_hooks_on`.

### Note from F-13 (2026-12-22)

*   **Map uploads don't travel on `Ingest.Upload`.** The forward note "F-13 decides whether map uploads are runs of `kind = 'mapping'`" is closed: maps are imported in the console ([F-13 design](F-13-map-upload.md), [ADR-0047](../adr/0047-legacy-map-import-platform-master.md)). `mission_runs.kind` stays `inspection`.
*   **§9 is amended by [ADR-0048](../adr/0048-browser-upload-of-map-files.md):** besides downloads, `/files/` accepts one signed `PUT`, only on a map import's incoming key (`t/{tenant}/sites/{site}/maps/{map}/incoming/{import}.pcd`), through its own Nginx location. `api` still only signs. Map uploads live outside `staging/`, so `ingest`'s sweeper never touches them.

### Note from F-20a (2026-12-22)

pg-boss was replaced by job tables of our own ([ADR-0050](../adr/0050-job-queue-in-postgresql.md)), which also amends ADR-0046. F-20's relay is a loop on that runtime. It enqueues one job per analyser for each `analysis_ready` row, and the results table makes sure each analysis is done once. `withJobTenant` is deleted in F-20a's P2, not moved. The text above is kept as built.

### Note from F-15b (2026-12-27)

The F-15 forward note (a nullable resolved POI key on `captures` and a reconciliation step) was built differently: F-15b links verified captures through a separate insert-only table, `app.poi_links`, written once by a worker sweep (F15b-D6), because verified captures do not change. `captures` is unchanged.

### Note from F-18a (2027-01-01)

Route dispatches create their `mission_runs` row at dispatch (`origin = 'dispatch'`, `robot_run_id` = the run's ID), with new nullable columns for the mission status, its reason and what was sent; the robot's first manifest attaches to it. Rows from uploads keep a null mission status and are outside the new unique index, so `ingest`'s upload path is unchanged ([F-18a design](F-18a-mission-dispatch.md) §6, [ADR-0062](../adr/0062-mission-delivery-behind-the-shim.md)). The text above is kept as built.

### Drift report (2027-01-01)

The note from F-18a above is corrected: `ingest` gained a second RPC, `Ingest.Fetch`, which serves the files a live delivery offered to the calling robot from `app.delivery_files`; `humanagi_ingest_rw` reads `deliveries` and `delivery_files` for it. The §5 tables are no longer written only by `ingest`: `api` inserts dispatched runs and robot-link moves their mission status. The forward note asking for a raised 1,000-entry limit (or multi-run missions) and manual run closing before dispatch was not met: F-18a shipped without them and moved both to F-18b (F18a-D20). The text above is kept as built.

## Note (2027-01-02, F-18b)

With an ingest target, the simulator also uploads without scene steps: each capture a dispatched legacy mission's stop `measure` makes is uploaded through `MissionUploads` on the robot's shared `Uploader`, as a synthetic JPEG `image` on the current slot, tagged `node:<graph id>:<n>`. Every run end (`onRunClosed`, however the run ended) finishes that run's manifest if it has entries, scripted runs included, so a scripted run's manifest becomes final at run end even without a `finish` step (F-18b §8). `ingest` is unchanged.
