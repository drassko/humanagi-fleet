// Synthetic test data (CLAUDE.md §5.2): two tenants with sites, people, memberships, grants and robots; not real data.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import type { Db, Query } from "../../../../src/db/index.js";
import { AUDIT_TABLES, resetAudit } from "../../support/connections.js";

export type TenantKey = "A" | "B";

export interface SeededTenant {
  tenantId: string;
  orgId: string;
  siteIds: [string, string];
  membershipIds: [string, string];
  grantIds: [string, string];
  /** One robot on the first site, with one used token and its current certificate (F-07). */
  robotId: string;
  tokenId: string;
  certificateId: string;
}

export interface Seeded {
  A: SeededTenant;
  B: SeededTenant;
  /** p1 and p2 are members of both tenants; spare has no membership anywhere. */
  persons: { p1: string; p2: string; spare: string };
}

const requestId = (): string => `test-${randomUUID()}`;

/** Fixture seeding writes tenant rows with nothing to audit (F-05, Technical Plan §5). */
export const SEED = { auditExempt: "test fixture seed" } as const;

/**
 * The worker's own queue bookkeeping (extend, fail, release) commits without an
 * audit row, as humanagi_db's JobClient does (F-20a, ADR-0051).
 */
export const JOB_BOOKKEEPING = { auditExempt: "job bookkeeping" } as const;

/** Runs an INSERT … RETURNING id through a raw client or a transaction's `Query`. */
async function one(q: Query | pg.Client, sql: string, params: unknown[]): Promise<string> {
  const rows =
    "connection" in q // a raw pg.Client; a transaction's Query has only `query`
      ? (await q.query<{ id: string }>(sql, params)).rows
      : await q.query<{ id: string }>(sql, params);
  const row = rows[0];
  if (!row) throw new Error(`No row returned by: ${sql}`);
  return row.id;
}

// Builders for platform tables, as humanagi_platform.

/** A tenant and its audit chain, opened as provisioning will (F-05, Technical Plan §4). */
export async function seedTenant(
  platform: pg.Client,
  name: string,
  orgId: string,
): Promise<string> {
  const id = await one(
    platform,
    "INSERT INTO app.tenants (name, keycloak_org_id) VALUES ($1, $2) RETURNING id",
    [name, orgId],
  );
  await platform.query("SELECT app.audit_open_tenant_chain($1, 'system', NULL, 'test:seed')", [id]);
  return id;
}

export function seedPerson(platform: pg.Client, displayName: string): Promise<string> {
  return one(
    platform,
    "INSERT INTO app.persons (keycloak_subject, display_name) VALUES ($1, $2) RETURNING id",
    [`subject-${randomUUID()}`, displayName],
  );
}

// Builders for tenant tables, inside db.tx (the tenant is the transaction's).

export function seedSite(q: Query, tenantId: string, name: string): Promise<string> {
  return one(
    q,
    "INSERT INTO app.sites (tenant_id, name, timezone) VALUES ($1, $2, 'Europe/Skopje') RETURNING id",
    [tenantId, name],
  );
}

export function seedMembership(
  q: Query,
  tenantId: string,
  personId: string,
  status: "invited" | "active" | "suspended" = "active",
): Promise<string> {
  // An invited membership carries its invitation (F-31's memberships_invitation CHECK).
  return status === "invited"
    ? one(
        q,
        "INSERT INTO app.memberships (tenant_id, person_id, status, invitation_id, invited_until) VALUES ($1, $2, 'invited', gen_random_uuid(), now() + interval '7 days') RETURNING id",
        [tenantId, personId],
      )
    : one(
        q,
        "INSERT INTO app.memberships (tenant_id, person_id, status) VALUES ($1, $2, $3) RETURNING id",
        [tenantId, personId, status],
      );
}

export function seedGrant(
  q: Query,
  tenantId: string,
  personId: string,
  role: string,
  siteId: string | null = null,
): Promise<string> {
  return one(
    q,
    "INSERT INTO app.role_grants (tenant_id, person_id, role, site_id) VALUES ($1, $2, $3, $4) RETURNING id",
    [tenantId, personId, role, siteId],
  );
}

/** 32 random bytes as SQL, for fingerprints and hashes in synthetic rows. */
const RANDOM_32 = "decode(md5(random()::text) || md5(random()::text), 'hex')";
const MODEL_A2W = "(SELECT id FROM app.robot_models WHERE code = 'A2-W')";

/**
 * A robot with a used enrollment token and the certificate issued for it, as
 * the robot's current certificate (F-07). Inside db.tx; the circular keys are
 * deferred to commit.
 */
export async function seedRobot(
  q: Query,
  tenantId: string,
  siteId: string,
  createdBy: string,
  name: string,
): Promise<{ robotId: string; tokenId: string; certificateId: string }> {
  const robotId = await one(
    q,
    `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, $3, ${MODEL_A2W}, $4, 'inspection', $5) RETURNING id`,
    [tenantId, siteId, name, `SN-${randomUUID()}`, createdBy],
  );
  const tokenId = await one(
    q,
    `INSERT INTO app.robot_enrollment_tokens (tenant_id, robot_id, secret_sha256, issued_by, expires_at)
     VALUES ($1, $2, ${RANDOM_32}, $3, now() + interval '1 day') RETURNING id`,
    [tenantId, robotId, createdBy],
  );
  const certificateId = await one(
    q,
    `INSERT INTO app.robot_certificates (tenant_id, robot_id, serial_hex, fingerprint_sha256,
       public_key_sha256, not_before, not_after, issuer_key_id, certificate_pem, token_id)
     VALUES ($1, $2, md5(random()::text), ${RANDOM_32}, ${RANDOM_32}, now() - interval '1 hour',
       now() + interval '365 days', 'ab', 'synthetic', $3) RETURNING id`,
    [tenantId, robotId, tokenId],
  );
  await q.query(
    `UPDATE app.robot_enrollment_tokens SET used_at = now(), bound_public_key_sha256 = ${RANDOM_32},
       certificate_id = $2 WHERE id = $1`,
    [tokenId, certificateId],
  );
  await q.query("UPDATE app.robots SET current_certificate_id = $2 WHERE id = $1", [
    robotId,
    certificateId,
  ]);
  return { robotId, tokenId, certificateId };
}

/** A certificate issued by the signer core (`issueRobotCertificate`), as stored. */
export interface IssuedForSeed {
  certificatePem: string;
  serialHex: string;
  fingerprintSha256: Buffer;
  publicKeySha256: Buffer;
  notBefore: Date;
  notAfter: Date;
  issuerKeyId: string;
}

/**
 * A robot whose current certificate is a real one (F-08's link tests), with
 * the used enrollment token it was issued for. `robotId` is chosen by the
 * caller, because the certificate names it. Inside db.tx with SEED, or in an
 * audited transaction that writes its own audit rows (F-10's dev fleet).
 */
export async function seedRobotWithCertificate(
  q: Query,
  tenantId: string,
  siteId: string,
  createdBy: string,
  robotId: string,
  name: string,
  issued: IssuedForSeed,
  options: { role?: "inspection" | "guide"; modelCode?: string } = {},
): Promise<{ certificateId: string; tokenId: string }> {
  await q.query(
    `INSERT INTO app.robots (id, tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, $3, $4, (SELECT id FROM app.robot_models WHERE code = $7), $5, $8, $6)`,
    [
      robotId,
      tenantId,
      siteId,
      name,
      `SN-${robotId}`,
      createdBy,
      options.modelCode ?? "A2-W",
      options.role ?? "inspection",
    ],
  );
  return seedCertificate(q, tenantId, robotId, createdBy, issued);
}

/**
 * Stores `issued` as the robot's current certificate, with a used enrollment
 * token issued by `issuedBy`. The robot has no current certificate (end it first).
 */
export async function seedCertificate(
  q: Query,
  tenantId: string,
  robotId: string,
  issuedBy: string,
  issued: IssuedForSeed,
): Promise<{ certificateId: string; tokenId: string }> {
  const tokenId = await one(
    q,
    `INSERT INTO app.robot_enrollment_tokens (tenant_id, robot_id, secret_sha256, issued_by, expires_at)
     VALUES ($1, $2, ${RANDOM_32}, $3, now() + interval '1 day') RETURNING id`,
    [tenantId, robotId, issuedBy],
  );
  const certificateId = await one(
    q,
    `INSERT INTO app.robot_certificates (tenant_id, robot_id, serial_hex, fingerprint_sha256,
       public_key_sha256, not_before, not_after, issuer_key_id, certificate_pem, token_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [
      tenantId,
      robotId,
      issued.serialHex,
      issued.fingerprintSha256,
      issued.publicKeySha256,
      issued.notBefore,
      issued.notAfter,
      issued.issuerKeyId,
      issued.certificatePem,
      tokenId,
    ],
  );
  await q.query(
    `UPDATE app.robot_enrollment_tokens SET used_at = now(), bound_public_key_sha256 = $3,
       certificate_id = $2 WHERE id = $1`,
    [tokenId, certificateId, issued.publicKeySha256],
  );
  await q.query("UPDATE app.robots SET current_certificate_id = $2 WHERE id = $1", [
    robotId,
    certificateId,
  ]);
  return { certificateId, tokenId };
}

/** The seeded site and robot of a tenant, for the row builders. */
function tenantOf(seed: Seeded, tenantId: string): SeededTenant {
  return tenantId === seed.A.tenantId ? seed.A : seed.B;
}

/**
 * One INSERT per tenant table that creates a new valid row for `tenantId`.
 * The cross-tenant test looks builders up by table name; a new tenant table
 * fails that test until it has a builder here.
 */
export const rowBuilders: Record<
  string,
  (seed: Seeded, tenantId: string) => { sql: string; params: unknown[] }
> = {
  sites: (_seed, tenantId) => ({
    sql: "INSERT INTO app.sites (tenant_id, name, timezone) VALUES ($1, $2, 'UTC') RETURNING id",
    params: [tenantId, `Extra site ${randomUUID()}`],
  }),
  memberships: (seed, tenantId) => ({
    sql: "INSERT INTO app.memberships (tenant_id, person_id, status, invitation_id, invited_until) VALUES ($1, $2, 'invited', gen_random_uuid(), now() + interval '7 days') RETURNING id",
    params: [tenantId, seed.persons.spare],
  }),
  role_grants: (seed, tenantId) => ({
    sql: "INSERT INTO app.role_grants (tenant_id, person_id, role) VALUES ($1, $2, 'viewer') RETURNING id",
    params: [tenantId, seed.persons.p1],
  }),
  robots: (seed, tenantId) => ({
    sql: `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
          VALUES ($1, $2, $3, ${MODEL_A2W}, $4, 'guide', $5) RETURNING id`,
    params: [
      tenantId,
      tenantOf(seed, tenantId).siteIds[1],
      `Extra robot ${randomUUID()}`,
      `SN-${randomUUID()}`,
      seed.persons.p1,
    ],
  }),
  robot_enrollment_tokens: (seed, tenantId) => ({
    sql: `INSERT INTO app.robot_enrollment_tokens (tenant_id, robot_id, secret_sha256, issued_by,
            expires_at, cancelled_at, cancelled_by)
          VALUES ($1, $2, ${RANDOM_32}, $3, now() + interval '1 day', now(), $3) RETURNING id`,
    params: [tenantId, tenantOf(seed, tenantId).robotId, seed.persons.p1],
  }),
  robot_certificates: (seed, tenantId) => ({
    sql: `INSERT INTO app.robot_certificates (tenant_id, robot_id, serial_hex, fingerprint_sha256,
            public_key_sha256, not_before, not_after, issuer_key_id, certificate_pem, token_id,
            ended_at, end_reason)
          VALUES ($1, $2, md5(random()::text), ${RANDOM_32}, ${RANDOM_32}, now(), now() + interval '1 day',
            'ab', 'synthetic', $3, now(), 'superseded') RETURNING id`,
    params: [tenantId, tenantOf(seed, tenantId).robotId, tenantOf(seed, tenantId).tokenId],
  }),
  // F-08: robot-link writes presence; api's tenant role only reads it, so this
  // INSERT is refused for any tenant (42501), as the test expects.
  robot_presence: (seed, tenantId) => ({
    sql: `INSERT INTO app.robot_presence (tenant_id, robot_id, site_id) VALUES ($1, $2, $3)`,
    params: [tenantId, tenantOf(seed, tenantId).robotId, tenantOf(seed, tenantId).siteIds[0]],
  }),
  // F-08: api queues commands (INSERT and SELECT only; no UPDATE or DELETE).
  commands: (seed, tenantId) => ({
    sql: COMMAND_INSERT,
    params: [tenantId, randomUUID(), tenantOf(seed, tenantId).robotId, seed.persons.p1],
  }),
  // F-08: robot-link inserts telemetry; api's tenant role only reads it, so this
  // INSERT is refused for any tenant (42501), as the test expects.
  telemetry_samples: (seed, tenantId) => ({
    sql: `INSERT INTO app.telemetry_samples (tenant_id, robot_id, time, frame) VALUES ($1, $2, now(), 'unknown')`,
    params: [tenantId, tenantOf(seed, tenantId).robotId],
  }),
  // F-45: robot-link inserts state changes; api's tenant role only reads them,
  // so this INSERT is refused for any tenant (42501), as the test expects.
  robot_state_changes: (seed, tenantId) => ({
    sql: `INSERT INTO app.robot_state_changes (tenant_id, robot_id, time, connected, paused,
      manual_run, changed, gap_before) VALUES ($1, $2, now(), true, false, false, '{connected}', false)`,
    params: [tenantId, tenantOf(seed, tenantId).robotId],
  }),
  // F-46: robot-link inserts events; api's tenant role only reads them, so
  // this INSERT is refused for any tenant (42501), as the test expects.
  robot_events: (seed, tenantId) => ({
    sql: `INSERT INTO app.robot_events (tenant_id, robot_id, site_id, time, received_at,
      received_seq, from_previous_boot, event_id, type, gap_before)
      VALUES ($1, $2, $3, now(), now(), 1, false, gen_random_uuid()::text, 'mission_started', false)`,
    params: [tenantId, tenantOf(seed, tenantId).robotId, tenantOf(seed, tenantId).siteIds[0]],
  }),
  // F-11: the platform functions write assignments and the tenant functions
  // attachments; api's tenant role only reads both, so these INSERTs are
  // refused for any tenant (42501), as the test expects.
  sensor_platform_assignments: (_seed, tenantId) => ({
    sql: `INSERT INTO app.sensor_platform_assignments (tenant_id, platform_unit_id, snapshot)
          VALUES ($1, gen_random_uuid(), '{}') RETURNING id`,
    params: [tenantId],
  }),
  sensor_attachments: (seed, tenantId) => ({
    sql: `INSERT INTO app.sensor_attachments (tenant_id, assignment_id, robot_id, attached_by)
          VALUES ($1, gen_random_uuid(), $2, $3) RETURNING id`,
    params: [tenantId, tenantOf(seed, tenantId).robotId, seed.persons.p1],
  }),
  // F-12: ingest writes the upload tables; api's tenant role only reads them,
  // so these INSERTs are refused for any tenant (42501), as the test expects.
  mission_runs: (seed, tenantId) => ({
    sql: `INSERT INTO app.mission_runs (tenant_id, site_id, robot_id, robot_run_id, assignment_id)
          VALUES ($1, $2, $3, gen_random_uuid(), gen_random_uuid()) RETURNING id`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[0], tenantOf(seed, tenantId).robotId],
  }),
  // F-18a: api inserts deliveries and file bytes (refused here only by the
  // tenant check); robot-link writes registries, so api's INSERT is refused
  // outright (42501). Foreign keys are checked after row security.
  deliveries: (seed, tenantId) => ({
    sql: `INSERT INTO app.deliveries (id, tenant_id, site_id, robot_id, run_id, request_id,
            request_body_hash, files, offer, command_id, command_request_hash, correlation_id,
            requested_seq, dispatched_seq, dispatched_by, deadline)
          VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), gen_random_uuid(), ${RANDOM_32},
            '[{"role":"mission"}]', '\\x0a00', gen_random_uuid(), ${RANDOM_32}, 'c', 1, 1, $4,
            now() + interval '2 minutes') RETURNING id`,
    params: [
      tenantId,
      tenantOf(seed, tenantId).siteIds[0],
      tenantOf(seed, tenantId).robotId,
      seed.persons.p1,
    ],
  }),
  delivery_files: (_seed, tenantId) => ({
    sql: `INSERT INTO app.delivery_files (tenant_id, sha256, size, bytes) VALUES ($1, ${RANDOM_32}, 2, '\\x7b7d')`,
    params: [tenantId],
  }),
  robot_map_registries: (seed, tenantId) => ({
    sql: `INSERT INTO app.robot_map_registries (tenant_id, robot_id, entries) VALUES ($1, $2, '[]')`,
    params: [tenantId, tenantOf(seed, tenantId).robotId],
  }),
  run_manifests: (_seed, tenantId) => ({
    sql: `INSERT INTO app.run_manifests (tenant_id, run_id, seq, file_id, sha256, size, object_key,
            entry_count, final, correlation_id)
          VALUES ($1, gen_random_uuid(), 1, 'manifest.x', ${RANDOM_32}, 1, 'k', 1, false, 'c') RETURNING id`,
    params: [tenantId],
  }),
  captures: (_seed, tenantId) => ({
    sql: `INSERT INTO app.captures (tenant_id, run_id, robot_id, file_id, slot, output, assignment_id,
            descriptor_id, descriptor_version, data_kind, content_type, captured_at, size, sha256,
            object_key, manifest_id, correlation_id)
          VALUES ($1, gen_random_uuid(), gen_random_uuid(), 'img-1', 'visual', 'image', gen_random_uuid(),
            'x', '1.0', 'image', 'image/jpeg', now(), 1, ${RANDOM_32}, 'k', gen_random_uuid(), 'c') RETURNING id`,
    params: [tenantId],
  }),
  run_skips: (_seed, tenantId) => ({
    sql: `INSERT INTO app.run_skips (tenant_id, run_id, skip_id, reason, manifest_id)
          VALUES ($1, gen_random_uuid(), 'skip-1', 'r', gen_random_uuid()) RETURNING id`,
    params: [tenantId],
  }),
  upload_files: (seed, tenantId) => ({
    sql: `INSERT INTO app.upload_files (tenant_id, robot_id, robot_run_id, file_id, kind, stream_id, correlation_id)
          VALUES ($1, $2, gen_random_uuid(), 'manifest.x', 'manifest', gen_random_uuid(), 'c') RETURNING id`,
    params: [tenantId, tenantOf(seed, tenantId).robotId],
  }),
  upload_chunks: (_seed, tenantId) => ({
    sql: `INSERT INTO app.upload_chunks (tenant_id, upload_file_id, index, sha256, size)
          VALUES ($1, gen_random_uuid(), 0, ${RANDOM_32}, 1)`,
    params: [tenantId],
  }),
  upload_refusals: (seed, tenantId) => ({
    sql: `INSERT INTO app.upload_refusals (tenant_id, robot_id, robot_run_id, file_id, reason)
          VALUES ($1, $2, 'r', 'f', 'NOT_LISTED')`,
    params: [tenantId, tenantOf(seed, tenantId).robotId],
  }),
  analysis_ready: (_seed, tenantId) => ({
    sql: `INSERT INTO app.analysis_ready (tenant_id, capture_id, run_id, correlation_id)
          VALUES ($1, gen_random_uuid(), gen_random_uuid(), 'c')`,
    params: [tenantId],
  }),
  // F-13: api records imports and (P5) makes versions current; the worker
  // writes bases and grids. Refused for another tenant (42501) either way.
  site_maps: (seed, tenantId) => ({
    sql: `INSERT INTO app.site_maps (tenant_id, site_id) VALUES ($1, $2)`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1]],
  }),
  maps: (seed, tenantId) => ({
    sql: `INSERT INTO app.maps (id, tenant_id, site_id, import_id, created_by)
          VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), $3) RETURNING id`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1], seed.persons.p1],
  }),
  map_bases: (_seed, tenantId) => ({
    sql: `INSERT INTO app.map_bases (tenant_id, map_id, object_key, file_name, size, sha256, point_count,
            bounds, pcd_header)
          VALUES ($1, gen_random_uuid(), 'k', 'x.pcd', 1, ${RANDOM_32}, 1, '{}', '{}') RETURNING id`,
    params: [tenantId],
  }),
  map_versions: (seed, tenantId) => ({
    sql: `INSERT INTO app.map_versions (tenant_id, site_id, map_id, base_id, number, origin, graph_file_name,
            graph_file_key, graph_file_sha256, graph_header, created_by)
          VALUES ($1, $2, gen_random_uuid(), gen_random_uuid(), 99, 'import', 'x.json', 'k', ${RANDOM_32},
            '{}', $3) RETURNING id`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1], seed.persons.p1],
  }),
  route_nodes: (_seed, tenantId) => ({
    sql: `INSERT INTO app.route_nodes (tenant_id, version_id, node_id, position, q_w, q_x, q_y, q_z, neighbors)
          VALUES ($1, gen_random_uuid(), 0, public.ST_SetSRID(public.ST_MakePoint(0, 0, 0), 0), 1, 0, 0, 0, '{}')`,
    params: [tenantId],
  }),
  route_edges: (_seed, tenantId) => ({
    sql: `INSERT INTO app.route_edges (tenant_id, version_id, node_a, node_b, length_m)
          VALUES ($1, gen_random_uuid(), 0, 1, 1)`,
    params: [tenantId],
  }),
  map_imports: (seed, tenantId) => ({
    sql: MAP_IMPORT_INSERT,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1], seed.persons.p1],
  }),
  map_grids: (_seed, tenantId) => ({
    sql: `INSERT INTO app.map_grids (tenant_id, base_id, algo_version) VALUES ($1, gen_random_uuid(), 1)
          RETURNING id`,
    params: [tenantId],
  }),
  // F-14a: a current period, keyed by its version.
  site_map_periods: (seed, tenantId) => ({
    sql: `INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
          VALUES ($1, $2, gen_random_uuid(), gen_random_uuid(), 99, now())`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1]],
  }),
  // F-15a (plan item 9): the editor's tables.
  map_version_extras: (_seed, tenantId) => ({
    sql: `INSERT INTO app.map_version_extras (tenant_id, version_id, extra_keys)
          VALUES ($1, gen_random_uuid(), '[]')`,
    params: [tenantId],
  }),
  map_drafts: (seed, tenantId) => ({
    sql: `INSERT INTO app.map_drafts (tenant_id, map_id, site_id, base_version_id, document, created_by)
          VALUES ($1, gen_random_uuid(), $2, gen_random_uuid(), '{}', $3)`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1], seed.persons.p1],
  }),
  map_zones: (_seed, tenantId) => ({
    sql: `INSERT INTO app.map_zones (tenant_id, version_id, zone_id, kind, geometry)
          VALUES ($1, gen_random_uuid(), gen_random_uuid(), 'no_go', ${SQUARE})`,
    params: [tenantId],
  }),
  map_notes: (_seed, tenantId) => ({
    sql: `INSERT INTO app.map_notes (tenant_id, version_id, note_id, position, text)
          VALUES ($1, gen_random_uuid(), gen_random_uuid(), public.ST_SetSRID(public.ST_MakePoint(0, 0), 0), 'n')`,
    params: [tenantId],
  }),
  // F-15b: a POI placement and a capture's link.
  map_pois: (seed, tenantId) => ({
    sql: `INSERT INTO app.map_pois (tenant_id, version_id, poi_id, site_id, node_id, name)
          VALUES ($1, gen_random_uuid(), gen_random_uuid(), $2, 1, 'POI')`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1]],
  }),
  poi_links: (seed, tenantId) => ({
    sql: `INSERT INTO app.poi_links (tenant_id, capture_id, site_id, method, reason)
          VALUES ($1, gen_random_uuid(), $2, 'none', 'no_poi_ref')`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1]],
  }),
  // F-16: a plan request (its version and person needn't exist: the insert is refused first).
  route_plans: (seed, tenantId) => ({
    sql: `INSERT INTO app.route_plans (id, tenant_id, site_id, map_id, version_id, robot_model_id,
            requested_by, request, state, job_id)
          VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), gen_random_uuid(),
            (SELECT id FROM app.robot_models WHERE code = 'GO2-W'), $3, '{}', 'pending', gen_random_uuid())`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1], seed.persons.p1],
  }),
  // F-16: a version's travel tables (no role but the definer writes them).
  route_travel_tables: (_seed, tenantId) => ({
    sql: `INSERT INTO app.route_travel_tables (tenant_id, version_id, engine_version, status, node_count)
          VALUES ($1, gen_random_uuid(), 1, 'too_large', 2)`,
    params: [tenantId],
  }),
  // F-17a: a route, its draft, a version and a validity answer (the referenced rows needn't
  // exist: the insert is refused first).
  routes: (seed, tenantId) => ({
    sql: `INSERT INTO app.routes (id, tenant_id, site_id, name, created_by)
          VALUES (gen_random_uuid(), $1, $2, 'Insert route', $3)`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1], seed.persons.p1],
  }),
  route_drafts: (seed, tenantId) => ({
    sql: `INSERT INTO app.route_drafts (route_id, tenant_id, site_id, document, created_by)
          VALUES (gen_random_uuid(), $1, $2, '{}', $3)`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1], seed.persons.p1],
  }),
  route_versions: (seed, tenantId) => ({
    sql: `INSERT INTO app.route_versions (id, tenant_id, route_id, number, map_version_id, engine_version,
            robot_model, start_node, end_node, stops, legs, length_m, time_s, published_by)
          VALUES (gen_random_uuid(), $1, gen_random_uuid(), 1, gen_random_uuid(), 1, 'GO2-W', 0, 0,
            '[]', '[]', 0, 0, $2)`,
    params: [tenantId, seed.persons.p1],
  }),
  route_validity: (_seed, tenantId) => ({
    sql: `INSERT INTO app.route_validity (tenant_id, route_version_id, map_version_id, engine_version,
            state, reasons, notes, time_s)
          VALUES ($1, gen_random_uuid(), gen_random_uuid(), 1, 'valid', '[]', '[]', 0)`,
    params: [tenantId],
  }),
  map_publishes: (seed, tenantId) => ({
    sql: `INSERT INTO app.map_publishes (id, tenant_id, site_id, map_id, draft_fencing, base_version_id,
            site_version_id, version_id, window_start, graph_sha256, graph_canonical_sha256, requested_seq,
            created_by, correlation_id)
          VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 1, gen_random_uuid(), gen_random_uuid(),
            gen_random_uuid(), 1000, ${RANDOM_32}, ${RANDOM_32}, 1, $3, 'c') RETURNING id`,
    params: [tenantId, tenantOf(seed, tenantId).siteIds[1], seed.persons.p1],
  }),
  map_handovers: (seed, tenantId) => ({
    sql: `INSERT INTO app.map_handovers (tenant_id, site_id, map_id, version_id, robot_id, kind, window_start,
            window_end, created_by)
          VALUES ($1, $2, gen_random_uuid(), gen_random_uuid(), $3, 'export', 1000, 2000, $4) RETURNING id`,
    params: [
      tenantId,
      tenantOf(seed, tenantId).siteIds[1],
      tenantOf(seed, tenantId).robotId,
      seed.persons.p1,
    ],
  }),
  robot_reviews: (seed, tenantId) => ({
    sql: `INSERT INTO app.robot_reviews (id, tenant_id, site_id, map_id, robot_id, base_version_id, base_source,
            graph_file_name, graph_sha256, created_by)
          VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), $3, gen_random_uuid(), 'stamp', 'r.json',
            ${RANDOM_32}, $4) RETURNING id`,
    params: [
      tenantId,
      tenantOf(seed, tenantId).siteIds[1],
      tenantOf(seed, tenantId).robotId,
      seed.persons.p1,
    ],
  }),
};

/** A synthetic 1 m square in the map frame (F-15a zones). */
const SQUARE = `public.ST_SetSRID(public.ST_GeomFromText('POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))'), 0)`;

/** A synthetic import awaiting its upload: $1 tenant, $2 site, $3 created by. */
const MAP_IMPORT_INSERT = `INSERT INTO app.map_imports (id, tenant_id, site_id, map_id, pcd_file_name, pcd_size,
    pcd_sha256, pcd_points, graph_file_name, graph_sha256, graph_header, requested_seq, created_by,
    correlation_id)
  VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 'x.pcd', 1, ${RANDOM_32}, 1, 'x.json', ${RANDOM_32},
    '{}', 1, $3, 'c') RETURNING id`;

/**
 * One complete map per tenant on its first site (F-13), written as the
 * superuser: a current Map with its base, version 1, a two-node route graph,
 * a pending grid, and its committed import. Synthetic: made-up keys and hashes.
 */
export async function seedMaps(superuser: pg.Client, seed: Seeded): Promise<void> {
  for (const key of ["A", "B"] as const) {
    const t = seed[key];
    const site = t.siteIds[0];
    const [mapId, importId, baseId, versionId] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    await superuser.query("BEGIN");
    try {
      await superuser.query(
        `INSERT INTO app.maps (id, tenant_id, site_id, current_version_id, import_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [mapId, t.tenantId, site, versionId, importId, seed.persons.p1],
      );
      await superuser.query(
        `INSERT INTO app.site_maps (tenant_id, site_id, current_map_id, next_version) VALUES ($1, $2, $3, 2)`,
        [t.tenantId, site, mapId],
      );
      await superuser.query(
        `INSERT INTO app.map_bases (id, tenant_id, map_id, object_key, file_name, size, sha256, point_count,
           bounds, pcd_header)
         VALUES ($1, $2, $3, $4, 'seed.pcd', 1200, ${RANDOM_32}, 100, '{}', '{}')`,
        [baseId, t.tenantId, mapId, `t/${t.tenantId}/sites/${site}/maps/${mapId}/bases/seed.pcd`],
      );
      await superuser.query(
        `INSERT INTO app.map_versions (id, tenant_id, site_id, map_id, base_id, number, origin, graph_file_name,
           graph_file_key, graph_file_sha256, graph_header, created_by)
         VALUES ($1, $2, $3, $4, $5, 1, 'import', 'seed.json', $6, ${RANDOM_32}, '{}', $7)`,
        [
          versionId,
          t.tenantId,
          site,
          mapId,
          baseId,
          `t/${t.tenantId}/sites/${site}/maps/${mapId}/graphs/${importId}.json`,
          seed.persons.p1,
        ],
      );
      for (const node of [0, 1]) {
        await superuser.query(
          `INSERT INTO app.route_nodes (tenant_id, version_id, node_id, position, q_w, q_x, q_y, q_z, neighbors)
           VALUES ($1, $2, $3, public.ST_SetSRID(public.ST_MakePoint($3::integer, 0, 0), 0), 1, 0, 0, 0, $4)`,
          [t.tenantId, versionId, node, [1 - node]],
        );
      }
      await superuser.query(
        `INSERT INTO app.route_edges (tenant_id, version_id, node_a, node_b, length_m) VALUES ($1, $2, 0, 1, 1)`,
        [t.tenantId, versionId],
      );
      await superuser.query(
        `INSERT INTO app.map_grids (tenant_id, base_id, algo_version) VALUES ($1, $2, 1)`,
        [t.tenantId, baseId],
      );
      // F-14a: version 1 is current from its creation.
      await superuser.query(
        `INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
         VALUES ($1, $2, $3, $4, 1, now())`,
        [t.tenantId, site, mapId, versionId],
      );
      await superuser.query(
        `INSERT INTO app.map_imports (id, tenant_id, site_id, map_id, state, pcd_file_name, pcd_size, pcd_sha256,
           pcd_points, graph_file_name, graph_sha256, graph_header, requested_seq, version_id, created_by,
           correlation_id, ended_at)
         VALUES ($1, $2, $3, $4, 'committed', 'seed.pcd', 1200, ${RANDOM_32}, 100, 'seed.json', ${RANDOM_32},
           '{}', 1, $5, $6, 'seed', now())`,
        [importId, t.tenantId, site, mapId, versionId, seed.persons.p1],
      );
      // F-15a (plan item 9): one row in each editor table.
      await superuser.query(
        `INSERT INTO app.map_version_extras (tenant_id, version_id, extra_keys) VALUES ($1, $2, '[]')`,
        [t.tenantId, versionId],
      );
      await superuser.query(
        `INSERT INTO app.map_drafts (tenant_id, map_id, site_id, base_version_id, document, created_by)
         VALUES ($1, $2, $3, $4, '{}', $5)`,
        [t.tenantId, mapId, site, versionId, seed.persons.p1],
      );
      await superuser.query(
        `INSERT INTO app.map_zones (tenant_id, version_id, zone_id, kind, geometry)
         VALUES ($1, $2, gen_random_uuid(), 'no_go', ${SQUARE})`,
        [t.tenantId, versionId],
      );
      await superuser.query(
        `INSERT INTO app.map_notes (tenant_id, version_id, note_id, position, text)
         VALUES ($1, $2, gen_random_uuid(), public.ST_SetSRID(public.ST_MakePoint(0, 0), 0), 'seed')`,
        [t.tenantId, versionId],
      );
      await superuser.query(
        `INSERT INTO app.map_publishes (id, tenant_id, site_id, map_id, draft_fencing, base_version_id,
           site_version_id, version_id, window_start, state, graph_sha256, graph_canonical_sha256,
           requested_seq, created_by, correlation_id, ended_at, failure_reason)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, $4, gen_random_uuid(), 1000, 'failed', ${RANDOM_32},
           ${RANDOM_32}, 1, $5, 'seed', now(), 'expired')`,
        [t.tenantId, site, mapId, versionId, seed.persons.p1],
      );
      // F-15b: a POI on node 1.
      await superuser.query(
        `INSERT INTO app.map_pois (tenant_id, version_id, poi_id, site_id, node_id, name)
         VALUES ($1, $2, gen_random_uuid(), $3, 1, 'Seed POI')`,
        [t.tenantId, versionId, site],
      );
      // F-16: a pending plan on the version.
      await superuser.query(
        `INSERT INTO app.route_plans (id, tenant_id, site_id, map_id, version_id, robot_model_id,
           requested_by, request, state, job_id)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, (SELECT id FROM app.robot_models WHERE code = 'GO2-W'),
           $5, '{}', 'pending', gen_random_uuid())`,
        [t.tenantId, site, mapId, versionId, seed.persons.p1],
      );
      // F-16: the version's travel tables, as a too_large row (no blob needed).
      await superuser.query(
        `INSERT INTO app.route_travel_tables (tenant_id, version_id, engine_version, status, node_count)
         VALUES ($1, $2, 1, 'too_large', 2)`,
        [t.tenantId, versionId],
      );
      // F-17a: a route with a draft and a published version on the seeded version, and its
      // validity answer there.
      const routeId = randomUUID();
      const routeVersionId = randomUUID();
      await superuser.query(
        `INSERT INTO app.routes (id, tenant_id, site_id, name, latest_version, created_by)
         VALUES ($1, $2, $3, 'Seed route', 1, $4)`,
        [routeId, t.tenantId, site, seed.persons.p1],
      );
      await superuser.query(
        `INSERT INTO app.route_drafts (route_id, tenant_id, site_id, document, state, created_by)
         VALUES ($1, $2, $3, '{}', 'closed', $4)`,
        [routeId, t.tenantId, site, seed.persons.p1],
      );
      await superuser.query(
        `INSERT INTO app.route_versions (id, tenant_id, route_id, number, map_version_id, engine_version,
           robot_model, start_node, end_node, stops, legs, length_m, time_s, published_by)
         VALUES ($1, $2, $3, 1, $4, 1, 'GO2-W', 0, 0, '[]', '[]', 0, 0, $5)`,
        [routeVersionId, t.tenantId, routeId, versionId, seed.persons.p1],
      );
      await superuser.query(
        `INSERT INTO app.route_validity (tenant_id, route_version_id, map_version_id, engine_version,
           state, reasons, notes, time_s)
         VALUES ($1, $2, $3, 1, 'valid', '[]', '[]', 0)`,
        [t.tenantId, routeVersionId, versionId],
      );
      await superuser.query(
        `INSERT INTO app.map_handovers (tenant_id, site_id, map_id, version_id, robot_id, kind, window_start,
           window_end, created_by)
         VALUES ($1, $2, $3, $4, $5, 'export', 1000, 2000, $6)`,
        [t.tenantId, site, mapId, versionId, t.robotId, seed.persons.p1],
      );
      await superuser.query(
        `INSERT INTO app.robot_reviews (id, tenant_id, site_id, map_id, robot_id, base_version_id, base_source,
           graph_file_name, graph_sha256, created_by)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'stamp', 'r.json', ${RANDOM_32}, $6)`,
        [t.tenantId, site, mapId, t.robotId, versionId, seed.persons.p1],
      );
      await superuser.query("COMMIT");
    } catch (err) {
      await superuser.query("ROLLBACK");
      throw err;
    }
  }
}

/**
 * One row in each F-12 upload table per tenant, written as the superuser: only
 * ingest's tenant role writes them. `assignments` are the tenants' kits
 * (`seedSensorKits`). Synthetic: made-up runs, files and checksums.
 */
export async function seedUploads(
  superuser: pg.Client,
  seed: Seeded,
  assignments: Record<TenantKey, { assignmentId: string }>,
): Promise<void> {
  for (const key of ["A", "B"] as const) {
    const t = seed[key];
    const runId = randomUUID();
    const robotRunId = randomUUID();
    const manifestId = randomUUID();
    const captureId = randomUUID();
    const uploadId = randomUUID();
    await superuser.query(
      `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, assignment_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [runId, t.tenantId, t.siteIds[0], t.robotId, robotRunId, assignments[key].assignmentId],
    );
    await superuser.query(
      `INSERT INTO app.run_manifests (id, tenant_id, run_id, seq, file_id, sha256, size, object_key,
         entry_count, final, correlation_id)
       VALUES ($1, $2, $3, 1, 'manifest.0001', ${RANDOM_32}, 100, $4, 2, false, 'seed')`,
      [
        manifestId,
        t.tenantId,
        runId,
        `t/${t.tenantId}/robots/${t.robotId}/runs/${runId}/manifests/1.json`,
      ],
    );
    await superuser.query(
      `INSERT INTO app.captures (id, tenant_id, run_id, robot_id, file_id, slot, output, assignment_id,
         descriptor_id, descriptor_version, data_kind, content_type, captured_at, size, sha256, state,
         verified_at, object_key, manifest_id, correlation_id)
       VALUES ($1, $2, $3, $4, 'img-0001', 'visual', 'image', $5, 'luxonis.oak-camera', '1.1', 'image',
         'image/jpeg', now(), 10, ${RANDOM_32}, 'verified', now(), $6, $7, 'seed')`,
      [
        captureId,
        t.tenantId,
        runId,
        t.robotId,
        assignments[key].assignmentId,
        `t/${t.tenantId}/robots/${t.robotId}/runs/${runId}/raw/${captureId}`,
        manifestId,
      ],
    );
    // F-15b: the capture's link (the robot gave no place).
    await superuser.query(
      `INSERT INTO app.poi_links (tenant_id, capture_id, site_id, method, reason)
       VALUES ($1, $2, $3, 'none', 'no_poi_ref')`,
      [t.tenantId, captureId, t.siteIds[0]],
    );
    await superuser.query(
      `INSERT INTO app.run_skips (tenant_id, run_id, skip_id, poi_ref, reason, manifest_id)
       VALUES ($1, $2, 'skip-0001', 'poi-2', 'Blocked', $3)`,
      [t.tenantId, runId, manifestId],
    );
    await superuser.query(
      `INSERT INTO app.upload_files (id, tenant_id, robot_id, robot_run_id, file_id, kind, run_id,
         next_index, bytes_received, stream_id, correlation_id)
       VALUES ($1, $2, $3, $4, 'img-0002', 'capture', $5, 1, 10, gen_random_uuid(), 'seed')`,
      [uploadId, t.tenantId, t.robotId, robotRunId, runId],
    );
    await superuser.query(
      `INSERT INTO app.upload_chunks (tenant_id, upload_file_id, index, sha256, size)
       VALUES ($1, $2, 0, ${RANDOM_32}, 10)`,
      [t.tenantId, uploadId],
    );
    await superuser.query(
      `INSERT INTO app.upload_refusals (tenant_id, robot_id, robot_run_id, file_id, reason, run_id)
       VALUES ($1, $2, $3, 'img-0003', 'NOT_LISTED', $4)`,
      [t.tenantId, t.robotId, robotRunId, runId],
    );
    await superuser.query(
      `INSERT INTO app.analysis_ready (tenant_id, capture_id, run_id, correlation_id)
       VALUES ($1, $2, $3, 'seed')`,
      [t.tenantId, captureId, runId],
    );
    // F-18a: a delivery (on the upload run; the FK only needs a run), its file
    // bytes and the robot's map registry. Synthetic.
    const sha = randomBytes(32);
    await superuser.query(
      `INSERT INTO app.delivery_files (tenant_id, sha256, size, bytes) VALUES ($1, $2, 2, '\\x7b7d')`,
      [t.tenantId, sha],
    );
    await superuser.query(
      `INSERT INTO app.deliveries (id, tenant_id, site_id, robot_id, run_id, request_id,
         request_body_hash, files, offer, command_id, command_request_hash, correlation_id,
         requested_seq, dispatched_seq, dispatched_by, deadline)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, gen_random_uuid(), ${RANDOM_32}, $5, '\\x0a00',
         gen_random_uuid(), ${RANDOM_32}, 'seed', 1, 1, $6, now() + interval '2 minutes')`,
      [
        t.tenantId,
        t.siteIds[0],
        t.robotId,
        runId,
        JSON.stringify([
          { role: "mission", name: "humanagi-m-x.json", size: 2, sha256: sha.toString("hex") },
        ]),
        seed.persons.p1,
      ],
    );
    await superuser.query(
      `INSERT INTO app.robot_map_registries (tenant_id, robot_id, entries)
       VALUES ($1, $2, '[{"mapId":"m1","pcdFile":"cloud.pcd","pcdDir":"/home/unitree/map"}]')`,
      [t.tenantId, t.robotId],
    );
  }
}

/** One synthetic telemetry sample per seeded robot (F-08), written as the superuser. */
export async function seedTelemetry(superuser: pg.Client, seed: Seeded): Promise<void> {
  for (const t of [seed.A, seed.B]) {
    await superuser.query(
      `INSERT INTO app.telemetry_samples (tenant_id, robot_id, time, frame, x_m, y_m, heading_rad,
         map_version, confidence, site_id)
       VALUES ($1, $2, now(), 'map', 1, 2, 0, 1, 0.9, $3)`,
      [t.tenantId, t.robotId, t.siteIds[0]],
    );
  }
}

/** One synthetic state-change row per seeded robot (F-45), written as the superuser. */
export async function seedStateChanges(superuser: pg.Client, seed: Seeded): Promise<void> {
  for (const t of [seed.A, seed.B]) {
    await superuser.query(
      `INSERT INTO app.robot_state_changes (tenant_id, robot_id, time, connected, site_id, paused,
         manual_run, changed, gap_before)
       VALUES ($1, $2, now(), true, $3, false, false, '{connected}', false)`,
      [t.tenantId, t.robotId, t.siteIds[0]],
    );
  }
}

/** One synthetic robot event per seeded tenant (F-46), written as the superuser. */
export async function seedEvents(superuser: pg.Client, seed: Seeded): Promise<void> {
  for (const t of [seed.A, seed.B]) {
    await superuser.query(
      `INSERT INTO app.robot_events (tenant_id, robot_id, site_id, time, received_at,
         received_seq, from_previous_boot, event_id, type, gap_before)
       VALUES ($1, $2, $3, now(), now(), 1, false, gen_random_uuid()::text, 'mission_started', false)`,
      [t.tenantId, t.robotId, t.siteIds[0]],
    );
  }
}

/** A queued synthetic pause command: $1 tenant, $2 command ID, $3 robot, $4 issued by. */
const COMMAND_INSERT = `INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, issued_at,
    ttl_ms, expires_at, requested_seq, request_hash, issued_by, correlation_id)
  VALUES ($1, $2, $3, 'pause', '\\x0a00'::bytea, now(), 10000, now() + interval '10 seconds', 1,
    ${RANDOM_32}, $4, 'synthetic') RETURNING id`;

/** One queued command per seeded robot (F-08), written as the superuser. */
export async function seedCommands(superuser: pg.Client, seed: Seeded): Promise<void> {
  for (const t of [seed.A, seed.B]) {
    await superuser.query(COMMAND_INSERT, [t.tenantId, randomUUID(), t.robotId, seed.persons.p1]);
  }
}

/**
 * Presence rows for the seeded robots (F-08, with F-10's presence v2 values),
 * written as the superuser: only robot-link's tenant role may write presence.
 */
export async function seedPresence(superuser: pg.Client, seed: Seeded): Promise<void> {
  for (const t of [seed.A, seed.B]) {
    await superuser.query(
      `INSERT INTO app.robot_presence (tenant_id, robot_id, site_id, connected, online_until, activity,
         supported_commands, allowed_commands, charging, mission_name, progress_reached,
         progress_total, progress_unit, state_changed_at)
       VALUES ($1, $2, $3, true, now() + interval '1 minute', 'idle',
         '[{"verb":"stop_request","effect":"halts_and_latches_error"}]', '{stop_request}', false,
         'Route (synthetic)', 0, 3, 'waypoint', now())`,
      [t.tenantId, t.robotId, t.siteIds[0]],
    );
  }
}

const PLATFORM_AUDIT_TABLES = ["platform_audit_events", "platform_audit_head"];
/** Platform catalogues seeded by migrations, which the reset keeps (F-07: the robot models). */
const SEEDED_CATALOGUES = ["robot_models"];

/**
 * Empties every table in schema `app`, as the superuser, except the catalogues
 * migrations seed. Called in `beforeEach`.
 * The audit tables are emptied by `resetAudit`, which handles their triggers.
 */
export async function resetTenantTables(superuser: pg.Client): Promise<void> {
  const result = await superuser.query<{ relname: string }>(
    "SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')",
  );
  const tables = result.rows
    .map((row) => row.relname)
    .filter(
      (name) =>
        !AUDIT_TABLES.includes(name) &&
        !PLATFORM_AUDIT_TABLES.includes(name) &&
        !SEEDED_CATALOGUES.includes(name),
    )
    .map((name) => `app.${superuser.escapeIdentifier(name)}`)
    .join(", ");
  if (tables !== "") {
    // The dev stack's ingest sweeps every 2 s (F-12), taking locks on some of
    // these tables; a TRUNCATE of all of them can then be a deadlock's victim
    // (40P01). The victim is rolled back whole, so the TRUNCATE is retried.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await superuser.query(`TRUNCATE ${tables} CASCADE`);
        break;
      } catch (err) {
        if ((err as { code?: string }).code !== "40P01" || attempt >= 5) throw err;
        await new Promise((r) => setTimeout(r, 100 * attempt));
      }
    }
  }
  await resetAudit(superuser);
}

async function seedTenantData(db: Db, tenantId: string, label: TenantKey, p1: string, p2: string) {
  const ctx = { tenantId, requestId: requestId(), actor: { kind: "system" as const } };
  return db.tx(
    ctx,
    async (q) => {
      const site1 = await seedSite(q, tenantId, `Plant ${label}1`);
      const site2 = await seedSite(q, tenantId, `Plant ${label}2`);
      const m1 = await seedMembership(q, tenantId, p1);
      const m2 = await seedMembership(q, tenantId, p2);
      const g1 = await seedGrant(q, tenantId, p1, "tenant_admin");
      const g2 = await seedGrant(q, tenantId, p2, "operator", site1);
      const robot = await seedRobot(q, tenantId, site1, p1, `Robot ${label}1`);
      return {
        siteIds: [site1, site2] as [string, string],
        membershipIds: [m1, m2] as [string, string],
        grantIds: [g1, g2] as [string, string],
        ...robot,
      };
    },
    SEED,
  );
}

/**
 * Tenants A and B, three persons, and per tenant two sites, two active
 * memberships (p1, p2) and two grants: p1 tenant-wide tenant_admin, p2 operator
 * on the first site; and one enrolled robot on the first site (F-07).
 */
export async function seedTwoTenants(platform: pg.Client, db: Db): Promise<Seeded> {
  const orgA = `org-a-${randomUUID()}`;
  const orgB = `org-b-${randomUUID()}`;
  const tenantA = await seedTenant(platform, "Tenant A (synthetic)", orgA);
  const tenantB = await seedTenant(platform, "Tenant B (synthetic)", orgB);
  const p1 = await seedPerson(platform, "Person One (synthetic)");
  const p2 = await seedPerson(platform, "Person Two (synthetic)");
  const spare = await seedPerson(platform, "Spare Person (synthetic)");
  const a = await seedTenantData(db, tenantA, "A", p1, p2);
  const b = await seedTenantData(db, tenantB, "B", p1, p2);
  return {
    A: { tenantId: tenantA, orgId: orgA, ...a },
    B: { tenantId: tenantB, orgId: orgB, ...b },
    persons: { p1, p2, spare },
  };
}

export const newRequestId = requestId;
