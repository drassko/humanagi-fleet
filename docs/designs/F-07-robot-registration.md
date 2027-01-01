# F-07 Robot registration and certificates

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-17; CI green). Approved 2026-12-17, after the brainstorm, the draft and `/egm:egm-review` (Stages 5 to 9 and a Stage 9 re-audit)
*   **Date:** 2026-12-17
*   **Backlog item:** F-07 (Full), milestone M2, [`docs/backlog.md`](../backlog.md)
*   **Implements:** [UC-18](../architecture/architecture-design.md) (register robots); Security controls (robot identity); data model (Robot, RobotModel); NFR-12, NFR-19; D-03, D-18, D-27 ([ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md)), D-29 ([ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md)), D-32 ([ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md)), D-37 ([ADR-0037](../adr/0037-database-roles-and-tenant-context.md))
*   **Rules:** "rule N" means the numbered non-negotiable rules in [CLAUDE.md §2](../../CLAUDE.md). The ones used here: 1 (the robot always opens the connection), 8 (tenant data behind row-level security), 13 (mutual TLS; tenant and robot ID from the client certificate), 15 (no secrets in logs; API keys hashed with Argon2id), 16 (credential changes audited), 18 (contracts change additively only), 21 and 22 (design tokens only; reserved status colours).

--------------------------------------------------------------------------------

## Overview

F-07 lets the people who run a site put robots on the platform. A tenant admin, or a site manager on their own site, registers a robot in the console. A tenant admin issues it a one-time enrollment token. On the robot, an enrollment client makes a private key, sends a certificate request with the token to the platform, and installs the certificate it gets back. From then on the certificate is the robot's identity: `robot-link` (F-08) and `ingest` (F-12) will accept a robot only through it, and read its tenant and robot ID from it alone (rules 1 and 13).

F-07 builds the platform side: the robot records, the tokens, the enrollment endpoint, the certificate signer, and the database function that tells `robot-link` and `ingest` which certificate is current for which robot. The enrollment client that runs on robots belongs to F-33 (the edge agent's link client and enrollment, [backlog](../backlog.md)); F-07 proves the contract end to end with a test client.

The feature also covers what happens later in a robot's life: moving it to another site, renewing its certificate, revoking it when the robot is lost or replaced, and retiring it. Within 60 seconds of a revocation, retirement or renewal, the database reports the old certificate as no longer current; `robot-link` (F-08) and `ingest` (F-12) refuse the robot on that basis (NFR-19).

## The Problem

Today's robots reach the pilot platform (the team's current single-tenant deployment) through the Edge Comms Agent with a shared setup ([`ROBOT_ONBOARDING.md`](../inputs/edge-comms-agent/docs/ROBOT_ONBOARDING.md)):

*   **Every robot uses the same TLS certificate and API key.** The certificate (`edge.crt`) names no robot. A robot's identity is a self-chosen `ROBOT_ID` plus a secret pinned on first connection. Anyone who copies those files from one robot can act as that robot, or claim any `ROBOT_ID` that is not yet pinned.
*   **Nothing ties a robot to a tenant.** The platform must be multi-tenant (rule 8); a robot that cannot prove its tenant cannot be allowed near tenant data.
*   **There is no revocation.** A lost robot, or a stolen copy of its files, keeps working until someone rotates the shared key on every robot.
*   **The trust anchor is copied by hand.** The engineer copies `ca.crt` to the robot and compares fingerprints by eye. A wrong file means the robot trusts the wrong server.
*   **The platform has no record of its robots.** There is no list of which robots belong to which site, of what model, with which serial number. Later features (dispatch, maps, routes, reports) all need that record.

ADR-0027 decided the shape of the answer: a CA per install, one certificate per robot whose key never leaves the robot, enrollment by one-time token, revocation within 60 s. F-07 builds the platform side of it, and settles what ADR-0027 left open: how the robot trusts the server on its first call, who may issue tokens, how many certificates one robot may hold, and how a robot's record changes over its life.

## Goals

*   **Register robots.** Tenant admins on any site, and site managers on their own sites, can register, view, list, move and retire robots, and revoke their certificates. Each robot has a display name, a model, a robot serial number unique among the tenant's robots that are not retired, a role (inspection or guide) and a site. A person can never act on a robot at a site they have no right to, even by naming another site in the request.
*   **A model catalogue.** The platform ships the models `GO2-W`, `A2-W` and `G1`. Their physical values (footprint, maximum speed, step height, energy profile) stay empty and are shown as "To confirm (robot specs pending)" until the real robot specs (input 4 in [`docs/inputs/README.md`](../inputs/README.md)) arrive.
*   **Issue enrollment tokens with step-up.** Only tenant admins issue tokens, with a recent second factor, as for every admin action (ADR-0032). A token is valid for 24 hours, for one robot, and one token per robot is open at a time.
*   **Enroll with one pasted string.** The token carries everything the client needs, including a pin of the robot CA root. The client refuses any server that does not match the pin; nobody copies a CA file.
*   **Keep the key on the robot.** The robot makes its private key; the platform only ever sees the certificate request.
*   **Issue certificates to a fixed profile.** One year, client authentication only, exactly one URI SAN `urn:humanagi:tenant:<tenant_id>:robot:<robot_id>`, no DNS or IP names, whatever the request asks for (ADR-0041).
*   **Retrying is safe.** If the answer is lost, sending the same token and the same key again returns the same certificate, as long as it is still the robot's current one.
*   **One certificate speaks for a robot.** Each robot has at most one current certificate. A new certificate replaces the old one at once; revoking or retiring clears it.
*   **The current certificates, for `robot-link` and `ingest`.** A database function lists every active tenant's current robot certificates, for a role F-08 and F-12 will log in with. It reflects a revoke, retire or renewal as soon as that transaction commits.
*   **Expiry is visible.** The console shows each robot's certificate state, and warns 30 and 7 days before it expires.
*   **Everything is audited.** Registering, changing, moving and retiring a robot, issuing and cancelling a token, issuing a certificate, revoking it, and refused enrollments of a known robot each write an audit entry (rule 16).
*   **Development and tests use certificates from the signer.** `pnpm dev` creates the development robot CA and the robot hostname's certificate; the simulated robot (`robot-sim`) and the tests use certificates issued by the same signer code as production.

Measured by:

*   A token issued in the console, used by the test client through Nginx's robot hostname, gives a certificate whose identity `robot-sim`'s identity check accepts.
*   A changed pin, an expired, used or cancelled token, and a token of another tenant each make the client fail, issue nothing, and leave a valid token unspent.
*   A database test: after revoke, retire or renewal commits, `app.robot_current_certificates()` no longer lists the old certificate; it lists only active tenants' robots, from at least two tenants.
*   A site manager can register, move, revoke and retire robots on their own sites only, and cannot issue a token.

## Non-Goals

*   **The enrollment client that runs on robots.** It belongs to F-33 (key, CSR, token, file layout, renewal timing); F-41's shim for today's agent uses it. F-07's test client proves the contract only.
*   **Self-renewal with the robot's current key.** Phase 1 renews with a fresh token. The platform endpoint for renewal with the current key is assigned to F-33's backlog entry (§13).
*   **The current-certificate cache and closing open connections.** `robot-link` (F-08) builds the cache over `app.robot_current_certificates()` and closes connections whose certificate stopped being current; `ingest` (F-12) does the same for uploads. F-08's acceptance criteria are extended in §13.
*   **Site managers issuing tokens.** A possible follow-up with an opt-in second factor (see Alternatives).
*   **Several certificates per robot.** The F-41 shim and the later agent share one robot identity.
*   **A separate signer container.** The intermediate CA key stays in `api` for phase 1, behind an interface that can move later.
*   **Installing a production install's keys and certificates.** `humanagi install` creating the CA, moving the root off the host, and issuing the robot hostname's certificate belong to F-29.
*   **Live refresh of the Robots page.** It comes with F-10, which wires the console's live client; F-07's page refetches after its own actions.
*   **Licence limits on robot count** (F-28), **super admin support access to robots** (F-40), **robot activity, connectivity and last seen** (F-08), **product images** (Unitree's permission is open), **editing the model catalogue in the console** (later).
*   **Tenant policy shortening the certificate lifetime.** One year for every robot in phase 1.
*   **Restricting a model's role.** Any model can be registered as inspection or guide until someone says otherwise.

## Open Questions

*   **Real robot specs (input 4).** Until they arrive, the model rows have no physical values, and features that need them (F-16 route planner) must refuse those models.
*   **Whether the model limits the role.** Assumed not; to confirm with the team.

## Critical User Journeys (CUJs)

### CUJ 1: Put a new robot on the platform

*   **Given**: a tenant admin signed in with a recent second factor; a site; a robot (an A2-W) whose Jetson resolves the platform's robot hostname (by site DNS or an `/etc/hosts` line) and runs the enrollment client (F-33).
*   **When**: the admin registers the robot (name, model `A2-W`, robot serial number, role inspection, site), clicks "Issue enrollment token", copies the token, and gives it to the client on the robot.
*   **Then**: the client fetches the robot CA chain, checks it against the pin, makes the key, sends the request and saves the certificate. The console shows the certificate valid for 365 days. The audit log shows the registration, the token issue and the certificate issue.

### CUJ 2: A site manager registers a robot

*   **Given**: a site manager of site A.
*   **When**: they register a robot at site A.
*   **Then**: the robot appears at site A with the state "Not enrolled" and the hint "A tenant admin issues the enrollment token". The site manager has no "Issue enrollment token" action (hidden by role). They can move the robot between their own sites, revoke its certificate and retire it. They cannot see or act on robots at site B.

### CUJ 3: The answer is lost on a weak link

*   **Given**: a robot on poor Wi-Fi, enrolling with a valid token.
*   **When**: the platform issues the certificate but the answer never arrives, and the client sends the same token and the same key again.
*   **Then**: the platform returns the same certificate, while it is still the robot's current one. No second certificate exists. With a different key, or after the certificate was revoked or replaced, the platform refuses and audits the attempt.

### CUJ 4: Revoke a lost robot

*   **Given**: an enrolled robot that has gone missing.
*   **When**: a site manager of its site clicks "Revoke certificate" and confirms.
*   **Then**: the robot has no current certificate; `app.robot_current_certificates()` stops listing it when the transaction commits; a `robot.certificate.changed` event is published; the audit log records who revoked it. Once F-08 is in place, `robot-link` refuses and disconnects the robot within 60 s. To bring the robot back, a tenant admin issues a new token and the robot enrolls again.

### CUJ 5: Renew before expiry

*   **Given**: a robot whose certificate expires in 25 days; the console shows the 30-day warning.
*   **When**: a tenant admin issues a fresh token and the robot enrolls again with it.
*   **Then**: the robot gets a new certificate valid for a year; the old one stops being current at once. Once F-08 is in place, a connection on the old certificate is closed within 60 s, and the robot connects with the new certificate when its software next loads it (how and when is F-33's).

### CUJ 6: Move and retire

*   **Given**: a robot at site A; a tenant admin.
*   **When**: the admin moves it to site B, and later retires it.
*   **Then**: the move keeps the certificate (it names the tenant and robot, not the site) and is audited with both sites. Retiring revokes the certificate, frees the robot serial number and name for a new record, keeps the robot's history, clears its site link and stores the site's name on the robot record; the retired robot never blocks the deletion of a site.

## Technical Plan (Architecture)

### 1. The pieces and how they talk

```text
 Console (browser)                        Robot (enrollment client, F-33)
   │ HTTPS, console hostname                │ HTTPS, robot hostname (SNI, DNS name)
   ▼                                        ▼
 ┌──────────────────────── nginx :443 ─────────────────────────┐
 │ server "console" (customer's certificate; default server)    │
 │   /v1/...  → api            /v1/robot-enrollment/* → 404     │
 │ server "robots" (robot CA intermediate certificate)          │
 │   /v1/robot-enrollment/*  → api        everything else → 404 │
 └──────────────────────────────┬───────────────────────────────┘
                                ▼
 ┌──────────────────────────── api ─────────────────────────────┐
 │ routes/robots.ts        register, list, move, retire, revoke │
 │ routes/robot-tokens.ts  issue, cancel (tenant admin, step-up)│
 │ routes/enrollment.ts    ca, enroll (public)                  │
 │ robots/signer.ts ── reads the intermediate robot CA key      │
 │ live bus ── robot.certificate.changed (in the transaction)   │
 └──────────────────────────────┬───────────────────────────────┘
                                ▼ tenant transactions (RLS)
 ┌────────────────────────── postgres ──────────────────────────┐
 │ app.robot_models (platform catalogue)                        │
 │ app.robots ─ current_certificate_id ─► app.robot_certificates │
 │ app.robot_enrollment_tokens                                  │
 │ app.robot_current_certificates() ← humanagi_robot_gateway    │
 └──────────────────────────────────────────────────────────────┘
                 ▲ F-08 robot-link, F-12 ingest (their own cache)
```

Shared code lives in one new server-only package, `packages/robot-identity`: the token format, the certificate profile and signer core, the robot identity parser (moved from `robot-sim`), and a test enrollment client. `api` uses it to issue; `robot-sim`'s tests use it to issue with the development CA; the stack test uses its client; F-08 and F-33 will reuse the identity parser and the token format.

### 2. Data model (one migration)

Tenant tables follow the F-03 pattern: `tenant_id`, forced row-level security on `app.current_tenant()`, reached only through the tenant entry point (`db.tx`, ADR-0037). Every `id` defaults to `gen_random_uuid()`; every tenant table has `UNIQUE (tenant_id, id)` for composite foreign keys.

**`app.robot_models`** (platform catalogue, no tenant, no row-level security; `humanagi_tenant_rw` may only read it):

| Column | Type | Rule |
| --- | --- | --- |
| `id` | uuid | primary key |
| `code` | text | unique, 1–16 characters (`GO2-W`, `A2-W`, `G1`) |
| `name` | text | 1–64 characters |
| `footprint_m` | numeric[] | null until confirmed; two values when set |
| `max_speed_mps`, `step_height_m` | numeric | null until confirmed |
| `energy_profile` | jsonb | null until confirmed |
| `specs_status` | text | `to_confirm` or `confirmed`; `confirmed` requires every physical value |

Seeded with codes and names only. Input 4 later fills the values by a new migration and sets `confirmed`.

**`app.robots`**:

| Column | Type | Rule |
| --- | --- | --- |
| `tenant_id`, `id` | uuid | |
| `site_id` | uuid | references `(tenant_id, id)` of `app.sites`, `ON DELETE RESTRICT`; null exactly when retired |
| `name` | text | display name, 1–64 characters |
| `model_id` | uuid | references `app.robot_models` |
| `hardware_serial` | text | robot serial number as entered, 1–128 characters |
| `hardware_serial_key` | text | generated: the serial upper-cased with all whitespace removed |
| `role` | text | `inspection` or `guide` |
| `legacy_name` | text | null, up to 64 characters: today's `ROBOT_ID` (for example `HGI-Go2W`), shown so F-41 can match today's agent to its record; never used to authenticate |
| `current_certificate_id` | uuid | null; references `(tenant_id, id)` of `app.robot_certificates`, deferrable |
| `created_at`, `created_by` | timestamptz, uuid | `created_by` references `app.persons` |
| `retired_at`, `retired_by` | timestamptz, uuid | null until retired |
| `site_name_at_retire` | text | the site's name, copied when retired |

*   **Checks:** `(site_id IS NULL) = (retired_at IS NOT NULL)` (constraint `robots_site_unless_retired`); `retired_at IS NULL OR current_certificate_id IS NULL`.
*   **Retiring** sets `site_id = NULL` and `site_name_at_retire` in the same transaction, so the site key stays a plain `RESTRICT`: deleting a site with an active robot raises 23503, which `DELETE /v1/sites/:siteId` already answers with `site-in-use`; a retired robot never blocks it.
*   **Uniqueness:** partial unique indexes `robots_serial_active_key` on `(tenant_id, hardware_serial_key)` and `robots_name_active_key` on `(tenant_id, lower(name))`, both `WHERE retired_at IS NULL`; the register and rename handlers map a violation of each, by name, to `robot-serial-taken` or `robot-name-taken`.

**`app.robot_certificates`** (every certificate ever issued; the revocation history):

| Column | Type | Rule |
| --- | --- | --- |
| `tenant_id`, `id` | uuid | |
| `robot_id` | uuid | references `(tenant_id, id)` of `app.robots` |
| `serial_hex` | text | 32 hex characters |
| `fingerprint_sha256` | bytea | 32 bytes, unique: SHA-256 of the DER |
| `public_key_sha256` | bytea | 32 bytes: SHA-256 of the subject public key info |
| `not_before`, `not_after` | timestamptz | |
| `issuer_key_id` | text | hex of the intermediate's subject key identifier |
| `certificate_pem` | text | |
| `token_id` | uuid | the token it was issued for; references `(tenant_id, id)` of `app.robot_enrollment_tokens` |
| `issued_at` | timestamptz | |
| `ended_at`, `end_reason`, `ended_by` | timestamptz, text, uuid | null while current; `end_reason` is `superseded`, `revoked` or `retired`; `ended_by` references `app.persons` (null when superseded by enrollment) |

Check: `(ended_at IS NULL) = (end_reason IS NULL)`. Index on `(tenant_id, robot_id, issued_at DESC)`.

**`app.robot_enrollment_tokens`**:

| Column | Type | Rule |
| --- | --- | --- |
| `tenant_id`, `id` | uuid | |
| `robot_id` | uuid | references `(tenant_id, id)` of `app.robots` |
| `secret_sha256` | bytea | 32 bytes |
| `issued_by`, `issued_at`, `expires_at` | uuid, timestamptz, timestamptz | `expires_at` = issue + 24 h |
| `cancelled_at`, `cancelled_by` | timestamptz, uuid | null until cancelled |
| `used_at`, `bound_public_key_sha256`, `certificate_id` | timestamptz, bytea, uuid | all null until used; all set when used; `certificate_id` references `(tenant_id, id)` of `app.robot_certificates` |

A token is **open** when `used_at IS NULL AND cancelled_at IS NULL AND expires_at > now()`. A partial unique index allows one unused, uncancelled token per robot (`WHERE used_at IS NULL AND cancelled_at IS NULL`); issuing a new token cancels the previous unused one in the same transaction, whether or not it has expired.

**Circular references:** the four tables are created first; the foreign keys `robots.current_certificate_id`, `robot_certificates.token_id` and `robot_enrollment_tokens.certificate_id` are added afterwards with `ALTER TABLE … ADD CONSTRAINT … DEFERRABLE INITIALLY DEFERRED`.

**Grants:** `humanagi_tenant_rw` gets SELECT on `robot_models`, and SELECT, INSERT, UPDATE on the three tenant tables. No DELETE: robots, certificates and tokens are history; retiring and ending replace deletion. This is the first tenant table without DELETE, so the cross-tenant test lists the three tables as a named exception that expects a permission error (item 9).

**`app.robot_current_certificates()`**: returns `(out_tenant_id, out_robot_id, out_fingerprint_sha256, out_not_after)` for every robot that is not retired and has a current certificate, in every **active** tenant.
*   The tenant tables force row-level security, and their policy also applies to `humanagi_owner`, so the function loops over active tenants and sets and restores `app.tenant_id` for each, exactly as `app.prov_tenants()` does (F-39).
*   `SECURITY DEFINER`, owned by `humanagi_owner`, fixed `search_path`; `EXECUTE` revoked from `PUBLIC` and granted only to `humanagi_robot_gateway`.
*   `humanagi_robot_gateway` is a new `NOLOGIN` role, created as `postgres` in a `DO` block before `SET LOCAL ROLE humanagi_owner` (the F-39 pattern), with `USAGE` on schema `app` and nothing else. F-08 and F-12 give their logins this role.
*   It reveals identifiers and fingerprints only. It is recorded in the ADR-0037 note as a relaxation of T2 (ADR-0037's rule that definer lookups answer for the caller's own tenant): the only cross-tenant read, for the two services that serve every tenant.

### 3. Who may do what

Two new site-level capabilities in [`capabilities.ts`](../../packages/shared/src/access/capabilities.ts):

*   **`robots.manage`** (tenant admin and site manager): open the Robots page; register, rename, move, revoke and retire robots at the site.
*   **`robots.enroll`** (tenant admin only): issue and cancel enrollment tokens at the site. Because only a tenant admin holds it, `ADMIN_ONLY_CAPABILITIES` derives it as admin-only, and the existing startup check in [`declaration.ts`](../../services/api/src/auth/declaration.ts) requires its routes to set `mfa: true`. No new mechanism.

**Site checks.** Every robot management route has the site in its path (`/v1/sites/:siteId/robots/...`), so the existing check reads the grant for that site. Each handler then loads the robot with `WHERE id = $robot AND site_id = $site` in the same transaction and answers `not-found` (404) when it does not match: a person can never reach a robot of another site by naming a site they manage. A retired robot has no site, so every management route answers `not-found` for it (without revealing that it existed). A move also requires `robots.manage` at the destination site, checked in the handler with `canAtSite` against the grants already read for the request (`forbidden`, 403, when missing); the route's declaration comment names this extra check. A move to a site that does not exist in the tenant answers `not-found`; a move to the robot's current site answers `validation` (400).

**Operators, analysts and viewers** see no Robots admin page (hidden, not disabled). F-10's fleet views show robots to every role through `fleet.view`.

### 4. The enrollment token

```text
hfe1.<tenant>.<token id>.<secret>.<robot host>.<pin>.<check>
```

*   **Separator and fields:** exactly seven fields separated by `.`; no field contains a `.`.
*   **`tenant`, `token id`:** UUIDs, 32 lowercase hex digits without dashes.
*   **`secret`:** 32 random bytes, base64url without padding (43 characters). Only its SHA-256 is stored.
*   **`robot host`:** the robot hostname and port as `name:port`, base64url without padding.
*   **`pin`:** base64url SHA-256 of the robot CA root's subject public key info (43 characters).
*   **`check`:** base64url of the first 4 bytes of SHA-256 over the ASCII text of everything before the final `.`, so a mangled paste is reported as "token mistyped" before anything is sent.

About 200 characters: pasted, never typed. It is shown once in the console and never again. Logs, problem details and the audit log carry the token ID only.

**Why SHA-256 and not Argon2id:** rule 15 names Argon2id for API keys, which people may choose and reuse. This secret is 32 random bytes made by the platform; it cannot be guessed, so a slow hash only adds work per enrollment attempt. The reason is recorded in the ADR-0027 amendment note (§13).

### 5. Issuing a certificate (server side)

`POST /v1/robot-enrollment` on the robot hostname: `auth: "public"`; audit action `robots.certificate.issued`; exempt from the CSRF guard (`CSRF_EXEMPT`, reason "robot enrollment: no cookie, authenticated by the token"); rate-limited to 30 requests a minute per client address. Body `{ token, csr }` (CSR in PEM, at most 8 KiB).

1.  **Parse** the token and its check; refuse a bad one with `enrollment-token-invalid` (logged, not audited: it names no tenant yet).
2.  **Look up, without locking** (a read-only `db.tx` for the token's tenant, actor `system`): the token row, its robot, and `db.tenantSummary` for the tenant. An unknown tenant or token finds nothing under row-level security → `enrollment-token-invalid` (logged, not audited). A wrong secret (constant-time comparison of the hashes) → `enrollment-token-invalid`.
3.  **Decide** from what was read:
    *   tenant not active → `tenant-not-active`;
    *   robot retired → `robot-retired`;
    *   token cancelled → `enrollment-token-cancelled`; expired → `enrollment-token-expired`;
    *   token used, the CSR's public key matches `bound_public_key_sha256`, and that certificate is still the robot's current one → **replay**: return the stored certificate (nothing is written, so nothing is audited);
    *   token used otherwise (a different key, or the certificate has since ended) → `enrollment-token-used`;
    *   CSR invalid (bad signature, not ECDSA P-256) → `csr-invalid` or `key-type-unsupported`.
    Each refusal of a known robot (wrong secret and the cases above, except the replay) is audited as `robots.enrollment.refused` with its reason, in its own small transaction with actor `{ kind: "robot", robotId }`, which commits; the problem is sent after the commit.
4.  **Issue** (a second `db.tx` with actor `{ kind: "robot", robotId }`): lock the token row (`SELECT … FOR UPDATE`) and re-check it is still open. If a concurrent request used it first, the handler throws a sentinel that rolls this transaction back (so it commits no lock without an audit entry), then repeats steps 2 and 3 with a fresh read: the same key gets the stored certificate (200), a different key gets `enrollment-token-used` with an audited `key-mismatch` refusal; ask the signer for a certificate; insert it; end the robot's previous current certificate as `superseded`; point `robots.current_certificate_id` at the new one; mark the token used and bind the key; audit `robots.certificate.issued`; publish `robot.certificate.changed` with `await bus.publish(event, q)`, which the bus delivers only on commit.
5.  **Answer** 200:

```json
{
  "certificate": "<PEM: the robot certificate>",
  "chain": "<PEM: the intermediate>",
  "robot": { "id": "…", "tenantId": "…", "name": "Q-07" },
  "notAfter": "2027-12-17T10:00:00Z"
}
```

The robot already holds the root from the CA fetch (§8). Field names are camelCase, as everywhere in the API. Fields are added, never changed (rule 18); clients ignore unknown fields. F-15 adds the bundle signing keys (ADR-0027) to this answer and defines how robots enrolled before it receive the first key.

`GET /v1/robot-enrollment/ca` on the robot hostname answers `application/pem-certificate-chain`: the intermediate, then the root. It is public material, so it has no rate limit.

### 6. The signer

`robots/signer.ts` in `api` exposes one interface, `RobotCertificateSigner.sign({ csr, tenantId, robotId }) → issued certificate`. It is the only code that reads the intermediate key. Its core (the profile below) is in `packages/robot-identity`, so tests issue with the same code. The server also accepts an injected signer (`ServerOptions.robots.signer`), so tests can use one with a CA made in memory (`makeTestCa()`).

**Profile** (ADR-0041, refined by this design): version 3; subject `CN=<robot id>`, ignoring the CSR's subject; exactly one URI SAN `urn:humanagi:tenant:<tenant>:robot:<robot>`; `basicConstraints CA:false` (critical); `keyUsage digitalSignature` (critical); `extendedKeyUsage clientAuth`; subject and authority key identifiers; a random positive 128-bit serial; `notBefore` = now − 1 h (robot clocks are not synchronised, ADR-0041); `notAfter` = the earlier of now + 365 days and the intermediate's own end; every extension the CSR requests is ignored. Signed with ECDSA P-256 / SHA-256 through `@peculiar/x509` on Node's WebCrypto.

**Key material:** `ROBOT_CA_DIR` (default `/etc/humanagi/robot-ca`) holds `intermediate.pem`, `intermediate.key` and `root.pem`, mounted read-only into the `api` container only. Only the signer module reads the key, but any code running in `api` could reach it (see Alternatives: separate signer). At start, `api` checks that the key matches the certificate and logs the intermediate's end date. Missing or mismatched material does not stop `api`: it logs the reason once, and both enrollment and token issue answer 503 `enrollment-unavailable` (with no root there is nothing to pin).

### 7. Revocation and the current certificate

There is no separate revocation list. A certificate is acceptable when it is its robot's current certificate, in an active tenant (`app.robot_current_certificates()`):

*   **Revoke** (`POST …/robots/:robotId/revoke`): ends the current certificate (`revoked`), clears `current_certificate_id`, cancels an open token, audits `robots.certificate.revoked`. No step-up: it only reduces access.
*   **Retire:** the same with `retired`, plus `retired_at`, `site_name_at_retire`, and `site_id = NULL`, freeing the serial and the name.
*   **New certificate:** the old one ends as `superseded` (§5).

Each publishes `robot.certificate.changed` inside its transaction: IDs only (`tenantId`, `siteId` — the site before retirement — and `robotId`), as every `LiveEvent` carries. F-08 uses it to act before its next reload; F-10 will refresh the console.

F-08 builds the cache over `app.robot_current_certificates()` and owns the 60 s bound: a reload at least every 30 s, an early retry after a failed reload, refusing new connections when its data is older than 60 s, and a rule for existing connections while its data is stale (§13).

### 8. Nginx and the robot hostname

A second `server` block in [`default.conf.template`](../../deploy/compose/nginx/default.conf.template) on port 443, `server_name ${ROBOT_HOSTNAME_NAME}`, with a certificate issued by the **robot CA intermediate**, as the `robot-link` and `ingest` server certificates are (ADR-0041: robots trust one chain for everything robot-facing). It proxies only `/v1/robot-enrollment` and below to `api`; everything else answers 404. The console's server block stays first, so it remains the default for any other name, and answers 404 for `/v1/robot-enrollment`.

**The robot hostname must be a DNS name.** Nginx picks the block by the name the client sends in the TLS handshake (SNI), and clients send none for an IP address: a robot dialling an address would reach the console block and get 404. Robots resolve the name through the site's DNS or an `/etc/hosts` line, as today's onboarding already edits robot configuration.

**How the robot trusts it without a CA file** (the pattern of kubeadm's `--discovery-token-ca-cert-hash`): the client first fetches `GET /v1/robot-enrollment/ca` without verifying the server, hashes the returned root's public key, and compares it with the pin in the token. Only if they match does it use that chain, with hostname checking, for the enrollment call. A man in the middle can answer the first call but cannot make its root match the pin. The same root is the one the robot will trust for `robot-link` and `ingest`.

`api` builds the token's pin from `root.pem` in `ROBOT_CA_DIR` and the host from `ROBOT_HOSTNAME` (`name:port`). Nginx uses `ROBOT_HOSTNAME_NAME` (the name alone): two settings, because Compose cannot split one.

**Dev:** `ROBOT_HOSTNAME=robots.localhost:8443` and `ROBOT_HOSTNAME_NAME=robots.localhost`; `dev-robot-ca.sh` issues Nginx's `robots.pem` for that name (§12). F-29 does the same at install.

### 9. The test enrollment client

`packages/robot-identity/src/testing/enroll.ts` exports `enrollForTest({ token, keyPair?, lookup? })`: it decodes the token, fetches the CA chain and checks the pin, makes a P-256 key (or uses the one given), builds a CSR with `@peculiar/x509`, calls the enrollment endpoint over TLS 1.3 with hostname checking, and returns the certificate, chain and key. `lookup` maps the robot hostname to an address, so tests reach `robots.localhost` without a hosts file. `src/testing/csr.ts` exports `makeTestCsr({ keyAlgorithm, sans?, extensions? })` for tests that need a valid or deliberately wrong CSR (RSA, P-384, DNS SANs, `CA:true`). Both are for tests only; the field client is F-33's.

### 10. Console

*   **Robots page** (`/robots`, Admin group, `robots.manage`): one site at a time, chosen from `GET /v1/sites` (the people pages' helpers), filtered with `canAtSite(grants, "robots.manage", siteId)` on the grants from `/v1/me`; a table of that site's robots (name, model, serial number, certificate state, expiry), with "Register robot". The page refetches after its own actions.
*   **Robot panel:** details; certificate state and expiry; actions "Issue enrollment token" and "Cancel token" (tenant admins only), "Revoke certificate", "Move Q-07", "Retire Q-07". Move offers the same site list as destinations.
*   **Confirm dialogs:** revoke says "Q-07 cannot connect until it enrolls again with a new token"; retire says "Q-07's certificate ends, an open token is cancelled, its serial number and name are freed, and it leaves site North plant. Its history is kept."
*   **Issue token dialog:** shows the token once with a copy button, says that closing the dialog loses it, and says how to give it to the robot's enrollment client.
*   **Certificate state** is its own neutral label with an icon and words: Not enrolled, Token issued (until …), Valid until …, Expires in N days (30 and 7 days), Expired, Revoked, Retired. It never uses the robot status chip or the reserved status and severity colours (rules 21 and 22).
*   **Model specs** show "To confirm (robot specs pending)", never 0 or blank.

### 11. Audit and logs

New audit actions in [`actions.ts`](../../services/api/src/audit/actions.ts), target kind `robot`, with these `details` (IDs and fixed values only):

| Action | Details |
| --- | --- |
| `robots.robot.registered` | `site_id`, `model_id`, `role` |
| `robots.robot.updated` | `fields` (names of the changed fields) |
| `robots.robot.moved` | `from_site_id`, `to_site_id` |
| `robots.robot.retired` | `site_id`, `certificate_id` (null if none) |
| `robots.token.issued` | `token_id`, `expires_at`, `cancelled_token_id` (null if none) |
| `robots.token.cancelled` | `token_id` |
| `robots.certificate.issued` | `certificate_id`, `serial_hex`, `fingerprint_sha256` (hex), `not_after`, `token_id`, `superseded_certificate_id` (null if none) |
| `robots.certificate.revoked` | `certificate_id`, `cancelled_token_id` (null if none) |
| `robots.enrollment.refused` | `token_id`, `reason`: `wrong-secret`, `token-expired`, `token-cancelled`, `token-used`, `key-mismatch`, `certificate-ended`, `robot-retired`, `tenant-not-active`, `csr-invalid`, `key-type-unsupported` |

The audit actor gains the kind `robot` with the robot's ID, which the audit table already allows. Attempts that name no existing tenant or token (bad check, unknown token) are logged as `robot.enroll.refused` with the client address and reason, never the token; they are rate-limited, not audited, since they belong to no tenant chain.

### 12. Development CA and the simulated robot

[`dev-robot-ca.sh`](../../deploy/compose/scripts/dev-robot-ca.sh) becomes the one development robot CA (dev and CI only; its production guard stays):

*   **`init`:** a root (`CN=HumanAGI Fleet DEV robot root, not for production`, 10 years) and an intermediate (`CN=HumanAGI Fleet DEV robot intermediate`, 3 years), written as `root.pem`, `root.key`, `intermediate.pem`, `intermediate.key` and `chain.pem` (intermediate then root). An F-06 single-level `ca.pem` found there is replaced, with a message.
*   **`server`** and **`negatives`:** signed by the intermediate; each `cert.pem` includes the intermediate.
*   **New `nginx <name>`:** writes `deploy/compose/certs/nginx/robots.pem` (certificate and intermediate) and `robots.key` (mode 644, like the folder's other key) for `DNS:<name>`, reissuing when the existing certificate's name differs.
*   **New `api`:** copies `intermediate.pem`, `intermediate.key` and `root.pem` into `deploy/compose/certs/api-robot-ca/` (directory mode 755, files mode 644, key included, as `dev-certs.sh` does for every mounted folder, because `api` runs as `node`, another user than the one who owns the checkout; only the unmounted `dev-robot-ca/` stays 700).
*   **`robot`** is removed: robot certificates come from enrollment, or, in tests and `robot-sim`'s CLI, from the signer core with this intermediate.

`pnpm dev` runs `init`, `nginx "$ROBOT_HOSTNAME_NAME"` and `api`, which needs OpenSSL 3 (macOS: `brew install openssl@3`), stated in the root `README.md` and the CLAUDE.md commands.

`robot-sim` sends the chain (certificate plus intermediate) and trusts the root; its `--cert`, `--key` and `--ca` flags stay. Its test setup becomes asynchronous: it runs `init`, `server` and `negatives`, then issues each test robot's certificate with the signer core into `.certs/robots/<id>/`, and treats the set as fresh by `root.pem`'s age. Its CLI modes that need robot certificates (`--scenario`, `--certs --robots n`) issue them the same way: for `SCENARIO_TENANT_ID`, with robot IDs derived from the index, into `<certs>/robots/<id>/`, only for those missing, reading the intermediate from `--certs`.

### 13. Changes to other documents

*   **New ADRs:** ADR-0042 (a robot hostname on Nginx, served with a robot CA certificate and pinned in enrollment tokens; requires a DNS name; amends ADR-0027's enrollment flow) and ADR-0043 (`packages/robot-identity` in the layout; amends ADR-0025 and CLAUDE.md §4).
*   **ADR-0027 amendment note:** one current certificate per robot, matched by fingerprint, replaces the serial revocation list; the cache and stream close move to F-08 and F-12; renewal by the current key is assigned to F-33; the signer stays in `api` behind an interface ("Revisit when": the first non-development install or F-29, whichever comes first); SHA-256 for the token secret, and why; enrollment returns the chain, and F-15 adds the signing keys and their first delivery.
*   **ADR-0037 note:** `app.robot_current_certificates()` and `humanagi_robot_gateway` as a T2 relaxation; `app.robot_models` as an exception, a platform catalogue without tenant data that `humanagi_tenant_rw` may read.
*   **Backlog:**
    *   F-07: depends on F-09 too.
    *   F-08 gains: "a cache over `app.robot_current_certificates()`, logged in with a role that holds `humanagi_robot_gateway`: a reload at least every 30 s, a retry 5 s after a failed reload, new connections refused when its data is older than 60 s, and existing connections closed when stale for longer than N s (N decided in F-08, or an explicit NFR-19 exception); a connected robot whose certificate stops being current is disconnected within 60 s and cannot reconnect".
    *   F-12 gains the same for open uploads.
    *   F-33 gains: "the platform endpoint for renewal with the current key: a CSR signed with the current key over a server nonce, accepted only while that key's certificate is current"; and "the enrollment client's on-robot file layout, ownership for the agent's service user, and atomic replacement of the key and certificate".
    *   F-41 gains: "uses F-33's enrollment client, or carries a minimal one if F-41 ships first".
    *   F-10 gains: "the Robots page refreshes on `robot.certificate.changed`".
*   **CLAUDE.md and the architecture document** (kept identical where they overlap): §4 layout gains `packages/robot-identity`; the role table: "Register robots" stays "Own sites" for site managers, and issuing enrollment tokens is tenant admins only; the data model rows (Robot gains display name, legacy name, current certificate, retired; new rows RobotCertificate and EnrollmentToken; RobotModel's fields "to confirm (input 4)"); NFR-19's mechanism "Revocation list cached for at most 60 s" becomes "current certificate per robot, reloaded at least every 30 s"; the ADR list gains ADR-0042 and ADR-0043.

## Alternatives Considered

### Identity and trust

#### The internal service CA for the robot hostname

*   **Pros**: a CA the install already has for internal hops (ADR-0030).
*   **Cons**: robots would hold two trust anchors (the internal CA for enrollment, the robot CA for `robot-link` and `ingest`); contradicts ADR-0041 ("robots trust one chain for everything robot-facing"); widens ADR-0030's scope; the robot CA chain returned at enrollment would not be covered by the pin.
*   **Reason for Rejection**: Rejected: the robot CA intermediate signs the robot hostname's certificate, and the token pins the robot CA root.

#### Pinning the console certificate's issuer on the console hostname

*   **Pros**: no second server block.
*   **Cons**: the console certificate is the customer's choice (often a public or corporate CA), so its issuer may change outside our control; robot traffic would share a hostname with browsers.
*   **Reason for Rejection**: Rejected: a robots-only hostname that serves nothing else, with a certificate from the robot CA.

#### Copying and checking a `ca.crt` on the robot by hand (today's onboarding)

*   **Pros**: no new endpoint; engineers already do it.
*   **Cons**: a second file to carry; the fingerprint is compared by eye; the step is easy to skip.
*   **Reason for Rejection**: Rejected: the token carries a pin, so one pasted string authenticates the server.

#### The whole CA certificate inside the token

*   **Pros**: no unverified first call.
*   **Cons**: a PEM certificate is about 600 characters, making the token about 800 characters, too long to paste reliably.
*   **Reason for Rejection**: Rejected: the pin (43 characters) plus a fetch checked against it gives the same guarantee.

#### A separate port for the robot block (so robots can use IP addresses)

*   **Pros**: robots could dial an address; no DNS or hosts entry.
*   **Cons**: a second published port and firewall rule on every install.
*   **Reason for Rejection**: Rejected for phase 1: the robot hostname must be a DNS name. Revisit if sites cannot add a hosts entry.

#### The robot block as Nginx's default server

*   **Pros**: robots could dial an address on 443.
*   **Cons**: console users who type the platform's address would land on the robot block.
*   **Reason for Rejection**: Rejected.

#### Renewal with the robot's current key, built in F-07

*   **Pros**: robots far from any field engineer renew themselves; no yearly token.
*   **Cons**: no client could call it until F-33; a nonce store and replay protection to build now.
*   **Reason for Rejection**: Rejected for F-07: renewal by a fresh token covers phase 1's yearly need. Self-renewal needs no Nginx client certificates (the robot signs a server nonce and the CSR with its current key over ordinary HTTPS), and a revoke also stops it, since only the current certificate's key may renew. Assigned to F-33.

#### A deny-list of revoked certificate serials (ADR-0027's wording)

*   **Pros**: the conventional model; matches ADR-0027's text.
*   **Cons**: every certificate ever issued stays valid until it expires or is revoked by its own serial, so renewals, retries, the F-41 shim and a later agent can leave a robot with several valid keys; a deny-list must be keyed by issuer and serial and grows with every rotation.
*   **Reason for Rejection**: Rejected: one current certificate per robot, matched by fingerprint, makes revoke, retire and renewal one check.

#### A separate signer container holding the intermediate key (the `provision-broker` pattern)

*   **Pros**: a bug that lets an attacker run code in `api`, the process most exposed to the network, would not reveal the key that mints robot identities. ADR-0027's principle is one job and the fewest readers per key.
*   **Cons**: one more container, network and certificate for every install; the signer must look up tokens, so the database module would have to be extracted from `api` into a shared package. (`provision-broker` is the container that already holds the Keycloak provisioning secret apart from `api`, ADR-0034.)
*   **Reason for Rejection**: Rejected for phase 1 on cost: the key stays in `api` behind a narrow signer interface, so it can move later without changing callers. ADR-0027's note sets the trigger: the first non-development install or F-29, whichever comes first.

### Who may do what

#### Site managers issue tokens after an opt-in second factor

*   **Pros**: a site manager at a remote site enrolls robots without a tenant admin.
*   **Cons**: ADR-0032 records the second factor only for tenant admins, so the sign-in callback, a new capability list and a second branch of the startup check would change; setting up an authenticator during step-up is unverified Keycloak behaviour; the console's shared API client would need an opt-out from its automatic step-up redirect; a new ADR.
*   **Reason for Rejection**: Rejected for F-07: tenant admins issue tokens. A follow-up when a real site needs it.

#### Step-up required of every site manager

*   **Pros**: one rule for all who register robots.
*   **Cons**: every site manager must set up an authenticator, even those who never enroll a robot; F-31's decision that invitees without a tenant-admin grant set up no authenticator would change.
*   **Reason for Rejection**: Rejected.

### Robot records

#### Model rows per family (A2, G1) with the variant stored separately

*   **Pros**: fewer catalogue rows; matches the design system's sample codes.
*   **Cons**: no row for the Go2-W, which F-41 must support; saying that the A2-W is an A2 is a physical claim only input 4 can make.
*   **Reason for Rejection**: Rejected: one row per variant in the field: `GO2-W`, `A2-W`, `G1`.

#### Model catalogue edited by the super admin in the console

*   **Pros**: new models without a release.
*   **Cons**: a screen, routes and audit for a list of three rows; the values must come from input 4 anyway.
*   **Reason for Rejection**: Rejected for now: migration seed rows; a console editor later.

#### Retirement as a hard delete

*   **Pros**: simplest data model.
*   **Cons**: loses the robot's history and audit trail.
*   **Reason for Rejection**: Rejected: retiring keeps history and frees the robot serial number.

#### Retired robots keep their site link until the site is deleted

*   **Pros**: a retired robot still links to a site that exists.
*   **Cons**: needs `ON DELETE SET NULL` on a composite key and a check that PostgreSQL reports as 23514, which the site delete route would have to learn to map.
*   **Reason for Rejection**: Rejected: retiring clears the site link and keeps the site's name; the site key stays `RESTRICT`.

#### Sites that ever had robots can never be deleted (archive instead)

*   **Pros**: history always points at a live site.
*   **Cons**: sites cannot be removed once a robot was registered there; F-31's site deletion would never apply to an operational site.
*   **Reason for Rejection**: Rejected.

#### Robot serial number unique across the platform

*   **Pros**: catches the same robot registered twice anywhere.
*   **Cons**: reveals across tenants that a serial exists; a robot sold to another customer could not register there while the first customer keeps its record.
*   **Reason for Rejection**: Rejected: unique per tenant, among robots that are not retired.

### Where the work goes

#### The field enrollment command in F-07 (`edge/enroll`)

*   **Pros**: a field-ready tool as soon as F-07 ships.
*   **Cons**: duplicates F-33 ("the agent generates its key and CSR on the robot and enrolls with a one-time token"); adds a Python package, a Python 3.8 exception, a CI matrix and a second implementation of the token format.
*   **Reason for Rejection**: Rejected: F-07 proves the contract with a test client; the field client is F-33's.

#### The current-certificate cache in F-07

*   **Pros**: matches the backlog's and ADR-0027's first split.
*   **Cons**: without F-08's loader and connections, a cache in F-07 could be tested only against a fake; its interface would be fixed before its first user ran against it.
*   **Reason for Rejection**: Rejected: F-07 ships the database function; F-08 builds the cache and owns the 60 s bound.

#### Live refresh of the Robots page in F-07

*   **Pros**: changes by another admin appear without a reload.
*   **Cons**: the console's live client is not wired yet; F-07 would make the first production use of it in an admin page.
*   **Reason for Rejection**: Rejected: the page refetches after its own actions; F-10 wires live refresh.

### Mechanics

#### Argon2id for the token secret

*   **Pros**: rule 15's choice for API keys.
*   **Cons**: a slow hash protects guessable secrets; a 256-bit random secret cannot be guessed.
*   **Reason for Rejection**: Rejected: SHA-256, with the reason recorded in the ADR-0027 note.

#### Per-token rate limits beside the per-address limit

*   **Pros**: finer control.
*   **Cons**: the 256-bit secret is not what the limit protects; a second dimension to configure and test.
*   **Reason for Rejection**: Rejected: one per-address limit of 30 a minute on enrollment; the CA fetch is not limited.

## Risks & Mitigations

| Risk | Impact | Mitigation | Owner |
| --- | --- | --- | --- |
| Code execution inside `api` | The intermediate key could be read; robot identities could be minted for any tenant | Key mounted into `api` only, read by the signer module only; revoke the intermediate and re-enroll per ADR-0027's runbook; separate signer at the first non-development install | F-07, F-29 |
| Database outage | `robot-link` cannot reload current certificates; a revoke during the outage is not applied | F-08 refuses new connections when its data is older than 60 s and sets a rule for existing ones (§13) | F-08 |
| Many robots behind one address (NAT) | Enrollment rate limit reached | 30 requests a minute per address; one enrollment needs two requests | F-07 |
| Robot hostname given as an IP address | Robot reaches the console block and gets 404 | DNS name required (§8); the test client and F-33's client report it plainly | F-07, F-33 |
| Fleet size | The cross-tenant function returns one row per robot | About 100 bytes a row: 10,000 robots ≈ 1 MB per reload, every 30 s | F-08 |
| Expired certificate on a robot nobody visits | The robot drops off the fleet | Console warnings at 30 and 7 days; self-renewal in F-33 | F-07, F-33 |

## Non-Functional Requirements

*   **Security & Privacy:**
    *   The robot's private key never leaves the robot; the platform signs only after verifying the CSR's signature.
    *   The token secret is stored only as a hash, shown once, never logged, and sent only in a request body.
    *   The enrollment endpoints exist only on the robot hostname; enrollment is rate-limited; cross-tenant use is refused by row-level security.
    *   The intermediate key is mounted read-only into `api` alone; only the signer module reads it; any code running in `api` could reach it.
    *   Every credential change is audited (rule 16).
*   **Performance & Latency:**
    *   `app.robot_current_certificates()` reflects a change when its transaction commits; F-08's cache turns that into the 60 s bound (NFR-19).
*   **Rollout & Rollback:**
    *   The migration is forward-only (ADR-0025): new tables, a new role and a new function; no existing table or row changes.
    *   Today's robots keep working on the pilot platform; they move to the new identity only through F-41 and F-33.
    *   An install without robot CA material keeps running; only enrollment answers 503.

## Additional Resources

*   [ADR-0025](../adr/0025-monorepo-layout-and-tooling.md), [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md), [ADR-0030](../adr/0030-tls-on-internal-hops.md), [ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md), [ADR-0037](../adr/0037-database-roles-and-tenant-context.md), [ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md)
*   [F-06 design](F-06-protobuf-contract.md) §8 (the development robot CA), [F-09 design](F-09-live-events.md) (the live bus), [F-31 design](F-31-users-roles-sites.md) (sites and grants), [F-39 design](F-39-super-admin-create-tenant.md) (the per-tenant loop in `app.prov_tenants()`)
*   [`ROBOT_ONBOARDING.md`](../inputs/edge-comms-agent/docs/ROBOT_ONBOARDING.md), [`docs/inputs/robots/versions.md`](../inputs/robots/versions.md)
*   kubeadm's `--discovery-token-ca-cert-hash` ([kubeadm join](https://kubernetes.io/docs/reference/setup-tools/kubeadm/kubeadm-join/)): the pattern for the pinned first contact.
*   Review record: the reports of the 2026-12-17 `/egm:egm-review` round (Stages 5 to 9) are summarised in this design's "Review history" note in [`docs/designs/README.md`](README.md).

## Future Improvements

*   **Self-renewal** with the current key (F-33).
*   **Site managers issuing tokens** with an opt-in second factor.
*   **A separate signer**, or a hardware key (ADR-0027 option C).
*   **Model catalogue editor** for the super admin; real specs from input 4.
*   **Tenant policy** for a shorter certificate lifetime.
*   **Expiry notifications** by email once the notification path exists (F-12 onward).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Built in two phases, each its own commit after the owner's approval, as in F-06. Contracts and records first (rule 18, CLAUDE.md §5.3).

*   **Phase 1, contracts and records:** the ADRs and document edits, the migration and its tests, `packages/robot-identity`, the live event type.
*   **Phase 2, the platform:** capabilities, routes, signer, Nginx, the development CA, `robot-sim`, the console, and the stack test.

### Target Files to Create/Modify

#### Phase 1: decisions and documents

##### 1. `docs/adr/0042-robot-hostname-and-pinned-enrollment.md` (Create)

*   **Type / Scope**: ADR.
*   **Proposed Changes**: Decision: a robot hostname on Nginx (SNI on port 443, a DNS name), served with a certificate from the robot CA intermediate, serving only robot-facing endpoints; the token's pin of the robot CA root; the fetch-then-check first contact. Alternatives considered and rejected: copy `ca.crt` by hand; the internal service CA; the whole CA in the token; a separate port; the robot block as default server. Amends ADR-0027's enrollment flow. F-29 follow-up: issue the robot hostname certificate at install.

##### 2. `docs/adr/0043-robot-identity-package.md` (Create)

*   **Type / Scope**: ADR.
*   **Proposed Changes**: Decision: `packages/robot-identity` (server-only TypeScript: token format, certificate profile and signer core, identity parser, test enrollment client) joins the layout. Amends ADR-0025 and CLAUDE.md §4.

##### 3. `docs/adr/0027-per-install-robot-ca-and-platform-keys.md` (Modify)

*   **Type / Scope**: ADR amendment note (supersede, never rewrite).
*   **Proposed Changes**: a dated note "Amended by F-07 and ADR-0042" with the points of Technical Plan §13; header "Amended by" gains ADR-0042.

##### 4. `docs/adr/0025-monorepo-layout-and-tooling.md`, `docs/adr/0037-database-roles-and-tenant-context.md`, `docs/adr/README.md` (Modify)

*   **Type / Scope**: ADR notes and index.
*   **Proposed Changes**: ADR-0025 "Amended by ADR-0043"; ADR-0037 a dated note (Technical Plan §13); index rows for ADR-0042 and ADR-0043 with "—" in the decision column (no new D-ID).

##### 5. `CLAUDE.md` and `docs/architecture/architecture-design.md` (Modify)

*   **Type / Scope**: project documents, kept identical where they overlap (CLAUDE.md §5.1 step 7).
*   **Proposed Changes**: the points of Technical Plan §13; the commands section notes that `pnpm dev` needs OpenSSL 3. The owner copies the architecture document edits into the claude.ai original.

##### 6. `docs/backlog.md` (Modify)

*   **Type / Scope**: backlog.
*   **Proposed Changes**: F-07 status `approved`, then `building` and `done`; the edits to F-07, F-08, F-10, F-12, F-33 and F-41 in Technical Plan §13.

##### 7. `docs/designs/F-07-robot-registration.md`, `docs/designs/README.md` (Modify)

*   **Type / Scope**: design record.
*   **Proposed Changes**: status updates; the index row with a one-line review history.

#### Phase 1: database

##### 8. `db/migrations/20261219100000_robots.sql` (Create)

*   **Type / Scope**: forward-only SQL migration (dbmate).
*   **Proposed Changes**:
    *   As `postgres`: a `DO` block creating `humanagi_robot_gateway` (`NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`) if absent; `ALTER ROLE … SET search_path = app, public`, `statement_timeout = '30s'`.
    *   `SET LOCAL ROLE humanagi_owner`; `GRANT USAGE ON SCHEMA app TO humanagi_robot_gateway`.
    *   The four tables of Technical Plan §2 with their columns, constraints (named, including `robots_site_unless_retired`), indexes and the deferrable certificate reference; the seed rows `GO2-W` (Unitree Go2-W), `A2-W` (Unitree A2-W), `G1` (Unitree G1).
    *   Row-level security enabled and forced on the three tenant tables, with the F-03 `tenant_isolation` policy; the grants of §2.
    *   `app.robot_current_certificates()` as in §2 (per-tenant loop with saved and restored `app.tenant_id`, over `status = 'active'` tenants); `REVOKE EXECUTE … FROM PUBLIC`; `GRANT EXECUTE … TO humanagi_robot_gateway`.
    *   Touches no audit table, so no `-- audit-reviewed:` line is needed.

##### 9. `services/api/test/db/robots.int.test.ts` (Create); `services/api/test/db/fixtures/synthetic/tenants.ts`, `services/api/test/db/cross-tenant.int.test.ts` (Modify)

*   **Type / Scope**: database integration tests (`pnpm test:db`) and their shared fixtures.
*   **Proposed Changes**:
    *   `robots.int.test.ts`:
        *   cross-tenant reads and writes of every new table fail (rule 8);
        *   the serial and name are unique only among robots that are not retired, and the serial key ignores case and whitespace;
        *   deleting a site with an active robot raises 23503 (the existing `DELETE /v1/sites/:siteId` already answers that with `site-in-use`; no change to the route); a retired robot has no site and never blocks deletion;
        *   one unused, uncancelled token per robot; a retired robot cannot hold a current certificate;
        *   `app.robot_current_certificates()`, called after `SET ROLE humanagi_robot_gateway` from the test superuser, lists current certificates of two active tenants, omits a suspended tenant's robots and a retired robot, and drops the old certificate as soon as a revoke, retire or supersede commits;
        *   `humanagi_api` and `humanagi_tenant_rw` cannot execute it; `humanagi_tenant_rw` cannot change `robot_models`.
    *   `fixtures/synthetic/tenants.ts`: row builders for `robots`, `robot_certificates` and `robot_enrollment_tokens`; `seedTenantData` seeds one robot, one certificate and one token per tenant; `resetTenantTables` excludes `robot_models`, so the migration's seed rows survive.
    *   `cross-tenant.int.test.ts`: the three new tables are a named exception to its DELETE check, which expects a permission error (42501) for them, because they grant no DELETE (§2).

##### 10. `services/api/test/db/catalog.int.test.ts` (Modify)

*   **Type / Scope**: catalog test.
*   **Proposed Changes**: `humanagi_robot_gateway` in the expected-roles query (`may_login false`; not a runtime role, so not in `RUNTIME_ROLES`); a test of the new definer function's security, `search_path`, owner and exact grants, modelled on the existing function tests; an exact-grants test on `robot_models`, modelled on the existing grants tests.

#### Phase 1: shared code

##### 11. `packages/robot-identity/` (Create)

*   **Type / Scope**: TypeScript workspace package, server-only (never imported by the console: an ESLint restriction).
*   **Proposed Changes**:
    *   `src/token.ts`: `encodeEnrollmentToken({ tenantId, tokenId, secret, host, pin })`; `decodeEnrollmentToken(text)` returning the fields or a `TokenFormatError` (`bad-prefix`, `bad-field-count`, `bad-check`, `bad-field`); `spkiPin(certificatePem)`.
    *   `src/identity.ts`: `robotIdentity(cert)`, `IdentityError` and `RobotIdentity`, moved from `packages/robot-sim/src/identity.ts` (which re-exports them); `robotUri(tenantId, robotId)`, new.
    *   `src/profile.ts`: `issueRobotCertificate({ csrPem, tenantId, robotId, ca: { certPem, keyPem }, now })` (Technical Plan §6), returning `{ certificatePem, serialHex, fingerprintSha256, publicKeySha256, notBefore, notAfter, issuerKeyId }`; `CsrError` (`csr-invalid`, `key-type-unsupported`).
    *   `src/testing/enroll.ts`: `enrollForTest` (Technical Plan §9); `src/testing/csr.ts`: `makeTestCsr`; `src/testing/ca.ts`: `makeTestCa()`, a root and intermediate in memory, which can also mint negative certificates (no URI SAN, two URI SANs, a DNS-only server certificate) for the identity tests.
    *   `src/index.ts`, `src/testing/index.ts` (export `./testing`), `package.json` (`test` and `typecheck` scripts; `@peculiar/x509` from the catalog in `dependencies`, so `api`'s production install includes it), `tsconfig.json`, `README.md` (what it holds, who uses it, never in the browser).
    *   `fixtures/synthetic/token-vectors.json`: valid and invalid token vectors, with a `"_synthetic"` field stating they are synthetic (CLAUDE.md §5.2), including a LAN-address host and an IPv6 host with port.
    *   Tests: `token.test.ts` (the vectors; round trip; every single-character change caught by the check; seven fields exactly); `profile.test.ts` (the issued certificate has exactly the profile; a CSR asking for DNS SANs, `serverAuth` or `CA:true` gets none of them; a bad signature, an RSA key or a P-384 key is refused; `notAfter` capped at the intermediate's end; serials differ across 1,000 issues); `identity.test.ts` (moved from `robot-sim`, using `makeTestCa()`'s negatives instead of the script's files); `enroll.test.ts` (against a local HTTPS server with a test CA: pin match succeeds, pin mismatch fails before the enrollment call).

##### 12. `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `eslint.config.js` (Modify)

*   **Type / Scope**: workspace configuration.
*   **Proposed Changes**: catalog gains `@peculiar/x509` (pinned); the console's restricted imports gain `@humanagi/robot-identity`.

##### 13. `packages/shared/src/live/events.ts`, `packages/shared/src/live/schema.ts`, `packages/shared/src/live/schema/live-event.schema.json`, `packages/shared/src/live/schema.test.ts` (Modify)

*   **Type / Scope**: live event contract (F-09).
*   **Proposed Changes**: `robot.certificate.changed` added to `LIVE_EVENT_TYPES` and to the strict schema's type union (the schema stays one flat object, `robotId` optional as today); the publishers always set `robotId`, and a route test checks it; channel `hf_live_robot` by its prefix; the JSON schema regenerated with `UPDATE_SCHEMAS=1`; tests for the new type.

#### Phase 2: the API

##### 14. `packages/shared/src/access/capabilities.ts`, `packages/shared/src/access/access.test.ts`, `apps/console/src/shell/registry.test.ts` (Modify)

*   **Type / Scope**: role map.
*   **Proposed Changes**: `robots.manage` added to `CAPABILITIES` and to `SITE_LEVEL`; `robots.enroll` added to `CAPABILITIES` and to `tenant_admin`'s site level only, so `ADMIN_ONLY_CAPABILITIES` derives it; the tests pinning each role's capabilities, the nav entries and their groups updated.

##### 15. `services/api/src/auth/csrf.ts`, `services/api/src/auth/csrf.test.ts` (Modify)

*   **Type / Scope**: CSRF exemptions.
*   **Proposed Changes**: `CSRF_EXEMPT` gains `POST /v1/robot-enrollment` with the reason of Technical Plan §5; the exact-list test updated.

##### 16. `services/api/src/db/index.ts`, `services/api/src/db/index.test.ts`, `services/api/test/db/audit-write.int.test.ts` (Modify)

*   **Type / Scope**: database access.
*   **Proposed Changes**: `Actor` gains `{ kind: "robot"; robotId: string }`; `actorId` is the robot ID for that kind (a non-UUID refused with `TenantContextMissing`); a test; and in `services/api/test/db/audit-write.int.test.ts` a test that an entry written with a robot actor records `actor_kind = 'robot'` and its ID.

##### 17. `services/api/src/audit/actions.ts` (Modify)

*   **Type / Scope**: audit catalogue.
*   **Proposed Changes**: the nine actions of Technical Plan §11, target kind `robot` (`target.id` is the robot's ID), stages `["done"]`, with those `details` as TypeBox objects (snake_case keys, as the existing actions use; API fields stay camelCase) and the refusal reason as a literal union.

##### 18. `services/api/src/plugins/problem.ts` (Modify)

*   **Type / Scope**: problem types (RFC 9457).
*   **Proposed Changes**: new types, one per line:
    *   `robot-serial-taken` (409; the detail never names the other robot's site)
    *   `robot-name-taken` (409; likewise)
    *   `robot-retired` (409)
    *   `enrollment-token-invalid` (401)
    *   `enrollment-token-expired` (409)
    *   `enrollment-token-used` (409)
    *   `enrollment-token-cancelled` (409)
    *   `csr-invalid` (400)
    *   `key-type-unsupported` (400)
    *   `enrollment-unavailable` (503)
    Existing `not-found` (404), `forbidden` (403), `validation` (400), `site-in-use` (409), `tenant-not-active` (409) and `rate-limited` (429) are reused. `robot-retired` is answered by enrollment only; the management routes answer `not-found` for a retired robot.

##### 19. `services/api/src/config.ts`, `services/api/src/config.test.ts` (Modify)

*   **Type / Scope**: configuration.
*   **Proposed Changes**: `Config.robots = { hostname, caDir, enrollmentRatePerMin }` from `ROBOT_HOSTNAME` (required, `name:port`), `ROBOT_CA_DIR` (default `/etc/humanagi/robot-ca`) and `ENROLLMENT_RATE_PER_MIN` (default 30).

##### 20. `services/api/package.json` (Modify)

*   **Type / Scope**: dependencies.
*   **Proposed Changes**: `"@humanagi/robot-identity": "workspace:*"`, so the image's install (`--filter "@humanagi/api..."`) includes it.

##### 21. `services/api/src/robots/signer.ts` and `signer.test.ts` (Create)

*   **Type / Scope**: the signer (Technical Plan §6).
*   **Proposed Changes**: `loadRobotSigner(dir)` reads the three files, checks the key matches the certificate, and returns a `RobotCertificateSigner` (`sign`, `chainPem`, `rootPem`, `notAfter`) or `{ missing: reason }`; the only reader of the key file. Tests with `makeTestCa()`: a matching set signs; a mismatched key or a missing file gives `missing`.

##### 22. `services/api/src/robots/store.ts` (Create)

*   **Type / Scope**: queries.
*   **Proposed Changes**: the SQL for robots, tokens and certificates, each run inside `db.tx`; the same-transaction site check of Technical Plan §3; ending a current certificate with its reason.

##### 23. `services/api/src/routes/robots.ts` and `robots.test.ts` (Create); `services/api/src/routes/schemas.ts`, `services/api/src/routes/sites.ts` (Modify)

*   **Type / Scope**: robot management routes, JSON Schema on request and response (OpenAPI generated); camelCase fields, as the rest of the API.
*   **Proposed Changes**:
    *   `schemas.ts` gains `encodeCursor` and `decodeCursor`, moved from `sites.ts` (which imports them), beside `PageQuery` and `DEFAULT_LIMIT`.
    *   **The robot shape**, used by every route that answers with a robot: `{ id, name, model: { id, code, name }, hardwareSerial, role, legacyName, certificateState, notAfter, tokenExpiresAt }`.
    *   **`certificateState`**, derived in this order, first match wins:
        1.  `retired` when `retired_at` is set;
        2.  `valid` when a current certificate's `not_after` is in the future;
        3.  `expired` when a current certificate's `not_after` is past;
        4.  `token_issued` when an open token exists (§2);
        5.  `revoked` when the last certificate ended as `revoked`;
        6.  `not_enrolled` otherwise.
        The console computes the 30- and 7-day warnings from `notAfter`.
    *   `GET /v1/robot-models` (any signed-in tenant session; no capability): `[{ id, code, name, footprintM, maxSpeedMps, stepHeightM, energyProfile, specsStatus }]`.
    *   `GET /v1/sites/:siteId/robots` (`robots.manage`): `PageQuery`, default limit 100, ordered by `name, id`; items in the robot shape; retired robots are not listed (they have no site).
    *   `POST /v1/sites/:siteId/robots` (`robots.manage`): body `{ name (1–64), modelId, hardwareSerial (1–128), role, legacyName? (≤ 64) }` → 201 with the robot; an unknown `modelId` → `validation`; audit `robots.robot.registered`.
    *   `GET /v1/sites/:siteId/robots/:robotId` (`robots.manage`) and `PATCH` (`robots.manage`; body `{ name?, legacyName? }` → 200 with the robot; audit `robots.robot.updated`).
    *   `POST …/move` (`robots.manage` on the source site and the destination site; body `{ toSiteId }` → 200 with the robot; audit `robots.robot.moved`; the answers of §3 for a missing destination grant, an unknown site and the current site).
    *   `POST …/revoke` (`robots.manage`; no step-up; → 200 with the robot; audit `robots.certificate.revoked`; publishes `robot.certificate.changed`).
    *   `POST …/retire` (`robots.manage`; → 200 with the robot; ends the certificate, cancels the token, sets `retired_at`, `site_name_at_retire` and `site_id = NULL`; audit `robots.robot.retired`; publishes `robot.certificate.changed`).
    *   Tests with `FakeDb`:
        *   each role's access;
        *   a site manager naming their own site for a robot of another site gets 404;
        *   a move to a site the person does not manage gets 403;
        *   a move to an unknown site gets 404, to the current site 400;
        *   a retired robot gets 404 on every route;
        *   serial and name conflicts (the detail names no site);
        *   retire, then register the same serial;
        *   events published inside the transaction with `robotId` set, and delivered only on commit (the in-memory bus).

##### 24. `services/api/src/routes/robot-tokens.ts` and `robot-tokens.test.ts` (Create)

*   **Type / Scope**: robot management routes.
*   **Proposed Changes**:
    *   `POST /v1/sites/:siteId/robots/:robotId/enrollment-token` (`robots.enroll`, `mfa: true`): cancels the previous unused token, creates one; → 201 `{ token, tokenId, expiresAt }`, the only time the token is returned; audit `robots.token.issued`; with no signer → 503 `enrollment-unavailable`.
    *   `DELETE …/enrollment-token` (`robots.enroll`, `mfa: true`): cancels; audit `robots.token.cancelled`.
    *   Tests: a site manager gets 403; a tenant admin without a recent second factor gets 403 `step-up-required`; the token decodes to the right tenant, host and pin; issuing twice leaves one unused token; a retired robot gets 404; no signer gives 503.

##### 25. `services/api/src/routes/enrollment.ts` and `enrollment.test.ts` (Create); `services/api/test/robots/enrollment.int.test.ts` (Create)

*   **Type / Scope**: enrollment routes (Technical Plan §5, §8); unit tests on `FakeDb`, and database tests (`pnpm test:db`) for what needs real locking and state.
*   **Proposed Changes**: `GET /v1/robot-enrollment/ca` and `POST /v1/robot-enrollment` as in §5, with the rate limit set per route as `auth/routes.ts` does.
    *   `enrollment.test.ts` (`FakeDb`, injected signer from `makeTestCa()`, CSRs from `makeTestCsr`):
        *   a fresh token issues a certificate with the profile and audits `robots.certificate.issued`;
        *   a different key gets `enrollment-token-used` and an audited `key-mismatch` refusal;
        *   expired, cancelled, wrong-secret, retired-robot and suspended-tenant cases each get their problem type and an audited refusal;
        *   an unknown token and a bad check get `enrollment-token-invalid` and no audit row;
        *   RSA and P-384 CSRs get `key-type-unsupported`, a bad signature `csr-invalid`;
        *   no signer gives 503;
        *   neither the response nor the captured logs contain the token.
    *   `enrollment.int.test.ts` (real database):
        *   the new certificate becomes current and the previous one ends as `superseded`;
        *   the same token and key returns the same certificate and writes nothing;
        *   after a revoke, the same request gets `enrollment-token-used` and an audited `certificate-ended` refusal;
        *   two concurrent requests with one token and one key produce one certificate, both answered 200; with two different keys, one gets 200 and the other `enrollment-token-used` with an audited `key-mismatch`; neither ends in a 500.

##### 26. `services/api/src/server.ts`, `services/api/src/index.ts` (Modify)

*   **Type / Scope**: wiring.
*   **Proposed Changes**:
    *   `ServerOptions.robots?: { signer?: RobotCertificateSigner | { missing: string }; hostname?: string; ratePerMin?: number }`, with test defaults: hostname `robots.localhost:8443`, rate 30, signer missing (so routes answer 503 unless a test injects one).
    *   `const bus = live.bus ?? new MemoryLiveBus(encodeLiveEvent)` hoisted and passed to the hub and to the robot and enrollment routes.
    *   `index.ts` passes `robots: { signer: await loadRobotSigner(config.robots.caDir), hostname: config.robots.hostname, ratePerMin: config.robots.enrollmentRatePerMin }`, as it passes the `users` options today; a missing signer is logged once.
    *   The three route files registered.

##### 27. `services/api/test/db/support/audit-drivers.ts`, `services/api/test/db/audit-coverage.int.test.ts` (Modify)

*   **Type / Scope**: audit coverage.
*   **Proposed Changes**: `audit-coverage.int.test.ts` builds its server with `robots: { signer: <a makeTestCa() signer> }`. One driver per new state-changing route: register, `PATCH`, move, revoke, retire, token `POST` (with step-up headers), token `DELETE`, and enrollment `POST` (token from the token route, CSR from `makeTestCsr`).

##### 28. `services/api/test/auth/sessions.int.test.ts`, `services/api/src/openapi.test.ts`, `services/api/openapi/v1.json` (Modify)

*   **Type / Scope**: route matrix and contract snapshot.
*   **Proposed Changes**:
    *   The matrix seeds one robot at the seeded site, substitutes `:robotId`, and runs the routes that change state (revoke, retire) last.
    *   Expected codes per kind of session:
        *   the robot management routes answer 401 without a session and 403 for a platform session;
        *   tenant admins get 2xx; token routes without a recent second factor get 403 `step-up-required`;
        *   site managers get 2xx on management routes and 403 on token routes;
        *   operators, analysts and viewers get 403;
        *   the enrollment routes answer without a session: `GET …/ca` 503 and `POST` 503 with the matrix's default (no signer).
    *   The OpenAPI snapshot updated (an additive change, also checked by oasdiff in CI).

#### Phase 2: Nginx, Compose and development certificates

##### 29. `deploy/compose/nginx/default.conf.template` (Modify)

*   **Type / Scope**: Nginx.
*   **Proposed Changes**: the console server stays first and gains `location ^~ /v1/robot-enrollment { return 404; }`; a new `server` on 443 with `server_name ${ROBOT_HOSTNAME_NAME}`, `ssl_certificate /etc/humanagi/tls/robots.pem`, `ssl_certificate_key /etc/humanagi/tls/robots.key`, `ssl_protocols TLSv1.3`, its own `resolver 127.0.0.11` and `set $api_upstream api:8443`, the same `proxy_ssl_*` lines and proxy headers as `/v1/` (including `X-Forwarded-For $remote_addr`), the `@api_unavailable` named location, `client_max_body_size 16k`, `location ^~ /v1/robot-enrollment` to `api`, and `location / { return 404; }`.

##### 30. `deploy/compose/docker-compose.yml`, `deploy/compose/docker-compose.dev.yml`, `deploy/compose/.env.example`, `deploy/compose/nginx/Dockerfile` (Modify)

*   **Type / Scope**: Compose.
*   **Proposed Changes**:
    *   `api` gains `ROBOT_HOSTNAME: ${ROBOT_HOSTNAME:?…}`, `ROBOT_CA_DIR`, `ENROLLMENT_RATE_PER_MIN` and the mount `./certs/api-robot-ca:/etc/humanagi/robot-ca:ro` (not mounted into `provision-broker`).
    *   `nginx` gains `ROBOT_HOSTNAME_NAME: ${ROBOT_HOSTNAME_NAME:?…}`, and `NGINX_ENVSUBST_FILTER` becomes `^(HTTPS_PORT|KEYCLOAK_LOGIN_RATE_PER_MIN|ROBOT_HOSTNAME_NAME)$`.
    *   `docker-compose.dev.yml`: `api` mounts `../../packages/robot-identity/src:/app/node_modules/@humanagi/robot-identity/src:ro`.
    *   `.env.example`: `ROBOT_HOSTNAME=robots.localhost:8443` and `ROBOT_HOSTNAME_NAME=robots.localhost`, with a comment that the name must be a DNS name and the port is `HTTPS_PORT`. `dev-secrets.sh` already copies every key from `.env.example`.
    *   `nginx/Dockerfile` (runtime stage, which must behave like Compose): `NGINX_ENVSUBST_FILTER` widened the same way, a default `ENV ROBOT_HOSTNAME_NAME=robots.localhost`, and its comment updated.

##### 31. `deploy/compose/scripts/dev-robot-ca.sh`, `deploy/compose/scripts/dev.sh`, `README.md` (Modify)

*   **Type / Scope**: the one development robot CA (Technical Plan §12).
*   **Proposed Changes**: `dev-robot-ca.sh` as in §12 (`init` with root and intermediate and the F-06 layout replaced; `server` and `negatives` from the intermediate; new `nginx <name>` and `api`; `robot` removed; header rewritten: dev and CI only, F-29 owns production keys). `dev.sh` reads `ROBOT_HOSTNAME_NAME` from `.env` (as it does `HTTPS_PORT`) and runs `init`, `nginx "$ROBOT_HOSTNAME_NAME"` and `api` after `dev-certs.sh`. The root `README.md` states the OpenSSL 3 prerequisite. File modes as in §12: `certs/api-robot-ca/` 755 with files 644; `robots.key` 644.

##### 32. `.github/workflows/ci.yml` (Modify)

*   **Type / Scope**: CI.
*   **Proposed Changes**: the `console-image` job runs `dev-robot-ca.sh init` and `nginx robots.localhost` after `dev-certs.sh`, and passes `-e ROBOT_HOSTNAME_NAME=robots.localhost` to the container.

#### Phase 2: the simulated robot

##### 33. `packages/robot-sim/` (Modify): `src/identity.ts` (re-export of `@humanagi/robot-identity`), `src/index.ts`, `src/tls.ts`, `src/robot.ts`, `src/scenario.ts`, `src/cli.ts`, `src/test/certs.setup.ts`, `src/test/helpers.ts`, `src/tls.test.ts`, `README.md`, `package.json`; `src/identity.test.ts` (Delete: moved to `packages/robot-identity`)

*   **Type / Scope**: `robot-sim` on certificates from the signer core.
*   **Proposed Changes**:
    *   clients send the certificate and the intermediate; the test server trusts `root.pem` (replacing `ca.pem` in every path);
    *   `certs.setup.ts` becomes `async`, runs `init`, `server`, `negatives`, issues each test robot's certificate with `issueRobotCertificate` and the dev intermediate (a CSR from `makeTestCsr`) into `.certs/robots/<id>/`, fresh by `root.pem`;
    *   the CLI modes `--scenario` and `--certs --robots n` issue as in §12;
    *   `src/index.ts` re-exports `robotIdentity`, `IdentityError` and `RobotIdentity` from `@humanagi/robot-identity`, and `package.json` depends on it;
    *   existing tests unchanged in what they assert.

#### Phase 2: the console

##### 34. `apps/console/src/pages/robots/` (Create): `RobotsPage.tsx`, `RobotPanel.tsx`, `RegisterRobotDialog.tsx`, `EnrollmentTokenDialog.tsx`, `MoveRobotDialog.tsx`, `CertificateState.tsx`, `robots-api.ts`, and `RobotsPage.test.tsx`; `apps/console/package.json` (Modify)

*   **Type / Scope**: React pages on the design system (Technical Plan §10).
*   **Proposed Changes**: the site picker from `GET /v1/sites` (reusing `people-api.ts`'s `sites`, `call` and `refusalText`) filtered with `canAtSite(grants, "robots.manage", siteId)`; the robots table for the selected site; the robot panel; token actions shown only with `robots.enroll`; the confirm dialogs with the consequences of §10; the token dialog (shown once, copy); `CertificateState` with the warnings; specs "To confirm (robot specs pending)". Styled with design-system tokens only, in both themes, every action reachable by keyboard (rule 21, CLAUDE.md §20.9). Token actions use the existing step-up redirect in `apiFetch`; no new step-up code. `apps/console/package.json` gains `@humanagi/robot-identity` in `devDependencies`, for the stack test only (item 37; ESLint keeps it out of `src/`). Component tests for each state, hidden actions by role, and refetch after each action.

##### 35. `apps/console/src/features.ts`, `apps/console/src/features.test.ts` (Modify)

*   **Type / Scope**: navigation.
*   **Proposed Changes**: the Robots page: `id: "robots"`, `path: "/robots"`, capability `robots.manage` (hidden otherwise), nav `{ label: "Robots", icon: Bot, group: "admin", order: 5 }`, and a lazy `load: () => import("./pages/robots/RobotsPage")`, as the other pages, so it is a separate chunk.

##### 36. `apps/console/e2e/shell/robots.spec.ts`, `apps/console/e2e/support/robots.ts` (Create)

*   **Type / Scope**: Playwright component flows with mocked API responses (`pnpm test:e2e`), axe in both themes, as `sites.spec.ts` and `support/people.ts` do.
*   **Proposed Changes**: register; issue a token (tenant admin); token actions absent for a site manager; revoke and retire confirmations; every certificate state.

##### 37. `apps/console/e2e/auth/robots.spec.ts` (Create)

*   **Type / Scope**: Playwright stack test (`pnpm test:stack`).
*   **Proposed Changes**: a tenant admin registers a robot and issues a token; the test calls `enrollForTest` with that token, `lookup` mapping `robots.localhost` to `127.0.0.1`, through Nginx at `robots.localhost:8443`; the console then shows "Valid until" a date 365 days ahead; revoke shows "Revoked"; the same `POST` on the console hostname gets 404; a token with a changed pin fails before the enrollment call and the token stays unused.

### Verification Plan

*   **Build and types:** `pnpm install`, `pnpm typecheck`, `pnpm lint`, the console build and `check:budget` (the Robots page is code-split).
*   **Unit tests:** `pnpm test` (robot-identity, shared, api, robot-sim, console).
*   **Database:** `pnpm test:db` (`robots.int.test.ts`, `robots/enrollment.int.test.ts`, the cross-tenant and catalog tests, audit write with a robot actor, audit coverage with the new drivers, the sessions matrix).
*   **Stack:** `pnpm test:stack` with `e2e/auth/robots.spec.ts` (real enrollment through Nginx's robot hostname).
*   **Components and accessibility:** `pnpm test:e2e` (`e2e/shell/robots.spec.ts` in both themes with axe).
*   **Repository checks:** `pnpm check:docs`, `pnpm check:live`, `pnpm check:migrations`, `pnpm check:audit-migrations`, `pnpm check:workspaces` (the new package has a `test` script), the Compose config check CI runs on `.env.example`, `pytest tools/`.
*   **Deferred:** the field enrollment client on a real robot (F-33); a connected robot dropped within 60 s of revocation (F-08).

### Build notes

Where the build differs from the plan above (kept here so this design matches the code):

*   **Phase 1 (2026-12-17):**
    *   `@peculiar/x509` needs the `reflect-metadata` polyfill (its dependency tsyringe requires it), so `packages/robot-identity` also depends on `reflect-metadata` (pinned in the catalog) and imports it before the library; a test that imports `@peculiar/x509` itself imports `reflect-metadata` first.
    *   `app.robots` also has `updated_at`, kept by the existing `app.touch_updated_at()` trigger, as the other tenant tables do.
    *   Moving the identity parser in Phase 1 meant `packages/robot-sim/src/identity.ts` became a re-export and `robot-sim` gained its dependency on `@humanagi/robot-identity` now; its `identity.test.ts` moved now too (item 33 lists both under Phase 2).
    *   The OpenSSL 3 note in the CLAUDE.md commands comes with Phase 2, when `dev.sh` starts to need it.
*   **Phase 2 (2026-12-17):**
    *   The cursor helpers moved to a new `services/api/src/routes/cursor.ts`, not `schemas.ts`: the decoder throws a `ProblemError`, and `schemas.ts` holds only TypeBox schemas.
    *   The robot route tests run against PostgreSQL (`services/api/test/robots/robots.int.test.ts`, `enrollment.int.test.ts`, on the F-31 users harness, which gained `robots`, `live` and `logger` options), not on `FakeDb`: the constraints, locks and races they check need the database. There is no `robots.test.ts` or `robot-tokens.test.ts`.
    *   Nginx's robot hostname certificate comes from `dev-robot-ca.sh nginx` (the robot CA, as §8 says), not `dev-certs.sh`; `dev.sh` runs `init`, `nginx` and `api` after `dev-certs.sh`.
    *   Revoking a robot that has an open token but no certificate cancels the token and audits `robots.token.cancelled`; with neither, revoke answers `validation`.
    *   The console has no separate robot panel: the actions are in each row's menu (`RobotsPage.tsx`), as on the Sites and Users pages. `CertificateState` is a console component with the design system's neutral tag styling; `Tag` knows only account states.
    *   `robot-sim` gained `src/issue.ts`, the issuer of robot certificates for its tests and CLI (signer core and the dev intermediate).
    *   `packages/robot-identity` uses Node's WebCrypto and passes keys to `@peculiar/x509` with `as never`, so it also compiles under the console's DOM types (the stack test imports it).

--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. This section records what the drift report found and how each finding was settled. The text above is kept as approved.

- **Fixed in code:**
  - The revoke confirmation says only "Q-07 cannot connect until it enrolls again with a new token", as §10 says. It no longer promises that the platform stops accepting the certificate within 60 seconds, because nothing enforces that until F-08. A component test checks the wording and the revoke call.
  - The robot audit actor has its tests (change target 16):
    - `test/db/audit-write.int.test.ts` checks that a robot actor is recorded as `actor_kind = 'robot'` with its ID;
    - `test/db/fail-closed.int.test.ts` checks that a robot ID that is not a UUID is refused with `TenantContextMissing`;
    - `test/robots/enrollment.int.test.ts` checks that enrollment's audit entries name the robot as actor.
  - Model specs: the register dialog shows the chosen model's physical specs, or "To confirm (robot specs pending)" (`modelSpecsText` in `robots-api.ts`).
  - Certificate state: an open token shows "Token issued · until <UTC time to the minute>". Within 7 days of its end, a certificate shows "Expires in N days, enroll again", in addition to the 30-day warning.
  - `robot.enroll.refused` log lines carry `client_address` (Nginx's `$remote_addr` through `trustProxy`). A test checks it.
  - The dev override mounts `packages/robot-identity/src` into `api` (change target 30).
  - New route tests:
    - renaming, and `robot-name-taken`;
    - conflict answers that name no site;
    - a retired robot answering 404 on every robot and token route;
    - `robot.certificate.changed` not delivered when the revoke fails at COMMIT (a deferred test trigger), and delivered once it commits.
  - New enrollment test: a token whose tenant field names another tenant is refused with `enrollment-token-invalid`, issues nothing, and leaves both tenants' tokens usable.
  - The stack test checks the issued certificate with `robotIdentity`, and checks "Valid … until <date>" and then "Revoked" on the Robots page.
  - Names are trimmed. Register and rename remove the surrounding whitespace from `name` and `legacyName`, so " Q-08 " conflicts with "Q-08", as the serial key already ignores whitespace; a name of only whitespace is refused with 400 `validation`. The unique index stays on `lower(name)`. This was found during the fix pass, not by the drift report.
- **Corrected (as built):**
  - **Enrollment decides in this order** (`decide` in `routes/enrollment.ts`):
    1. wrong secret;
    2. tenant not active;
    3. robot retired;
    4. token cancelled;
    5. the CSR (`csr-invalid` or `key-type-unsupported`);
    6. token used: a replay when the key matches and the bound certificate is still current, otherwise `key-mismatch` or `certificate-ended`;
    7. token expired;
    8. issue.

    So the holder of the bound key can fetch the same current certificate after the token's 24 hours. This gives nothing new: only that key gets the certificate, and only while it is current. A used or expired token with a bad CSR is answered with the CSR's problem type.
  - **Refusal reasons:** reuse of a used token is audited as `key-mismatch` or `certificate-ended`. Both answer `enrollment-token-used`. The reason `token-used` stays in the audit catalogue, because audit contracts change additively, but nothing writes it.
  - **Revoking a robot that has only an open token** cancels the token, audits `robots.token.cancelled` and also publishes `robot.certificate.changed`. F-08's cache reloads on it, which does no harm.
  - **`DELETE …/enrollment-token`** answers 404 `not-found` ("the robot has no open token") when there is no unused, uncancelled token. It cancels an unused token even after its expiry.
  - **The migration has two more items than the data model lists:**
    - the check `robot_enrollment_tokens_cancelled`: `cancelled_at` and `cancelled_by` are set together;
    - the index `robots_site` on `(tenant_id, site_id, name)`, for the per-site list.
  - **`enrollForTest`** takes `keys`, not `keyPair`.
  - **`decodeEnrollmentToken`** trims surrounding whitespace before it parses, so a pasted token with a newline is accepted. F-33's field client must do the same.
- **Accepted:** the serial-uniqueness test signs 200 certificates, not 1,000, to stay within CI's time budget (commit `e4760d3`). 200 still catch a fixed or low-entropy serial.

### Drift report (2027-01-01)

The enrollment answer carries an optional `signingKey` (`keyId`, raw public key in base64) since F-18a, not F-15. There is no first-key path for robots enrolled earlier: no field robot predates F-42, so such a robot is re-enrolled (ADR-0027 amendment, ADR-0062). The text above is kept as built.
