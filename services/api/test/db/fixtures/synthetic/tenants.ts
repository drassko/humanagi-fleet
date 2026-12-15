// Synthetic test data (CLAUDE.md §5.2): two tenants with sites, people, memberships and grants; not real data.
import { randomUUID } from "node:crypto";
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
};

const PLATFORM_AUDIT_TABLES = ["platform_audit_events", "platform_audit_head"];

/**
 * Empties every table in schema `app`, as the superuser. Called in `beforeEach`.
 * The audit tables are emptied by `resetAudit`, which handles their triggers.
 */
export async function resetTenantTables(superuser: pg.Client): Promise<void> {
  const result = await superuser.query<{ relname: string }>(
    "SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')",
  );
  const tables = result.rows
    .map((row) => row.relname)
    .filter((name) => !AUDIT_TABLES.includes(name) && !PLATFORM_AUDIT_TABLES.includes(name))
    .map((name) => `app.${superuser.escapeIdentifier(name)}`)
    .join(", ");
  if (tables !== "") await superuser.query(`TRUNCATE ${tables} CASCADE`);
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
      return {
        siteIds: [site1, site2] as [string, string],
        membershipIds: [m1, m2] as [string, string],
        grantIds: [g1, g2] as [string, string],
      };
    },
    SEED,
  );
}

/**
 * Tenants A and B, three persons, and per tenant two sites, two active
 * memberships (p1, p2) and two grants: p1 tenant-wide tenant_admin, p2 operator
 * on the first site.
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
