// Connections for the database tests. They run in the api-test container on the
// internal network (rule 14); every connection uses TLS with verify-full.
import { readFileSync } from "node:fs";
import pg from "pg";
import { expect } from "vitest";
import type { DbConfig } from "../../../src/config.js";

export type TestRole =
  | "postgres"
  | "humanagi_api"
  | "humanagi_platform"
  | "humanagi_provisioner"
  | "humanagi_robot_link"
  | "humanagi_ingest"
  | "humanagi_worker";

const PASSWORD_VARIABLE: Record<TestRole, string> = {
  postgres: "TEST_SUPERUSER_PASSWORD",
  humanagi_api: "API_DB_PASSWORD",
  humanagi_platform: "PLATFORM_DB_PASSWORD",
  humanagi_provisioner: "PROVISIONER_DB_PASSWORD",
  humanagi_robot_link: "ROBOT_LINK_DB_PASSWORD",
  humanagi_ingest: "INGEST_DB_PASSWORD",
  humanagi_worker: "WORKER_DB_PASSWORD",
};

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`Database tests need ${name}`);
  return value;
}

/** A `DbConfig` for one role, built from the api-test environment. */
export function dbConfig(role: TestRole): DbConfig {
  return {
    host: env("DB_HOST"),
    port: Number(process.env.DB_PORT ?? "5432"),
    database: env("DB_NAME"),
    user: role,
    password: env(PASSWORD_VARIABLE[role]),
    caFile: env("CA_FILE"),
  };
}

/** A single connection as `role`. The caller ends it. */
export async function connect(role: TestRole): Promise<pg.Client> {
  const cfg = dbConfig(role);
  const client = new pg.Client({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    application_name: `humanagi-api-test-${role}`,
    ssl: {
      ca: readFileSync(cfg.caFile),
      rejectUnauthorized: true,
      servername: cfg.host,
      minVersion: "TLSv1.3",
    },
  });
  await client.connect();
  return client;
}

/** Awaits `action` and expects it to fail with SQLSTATE `code`; returns the error. */
export async function expectSqlState(
  action: Promise<unknown>,
  code: string,
): Promise<pg.DatabaseError> {
  try {
    await action;
  } catch (err) {
    expect((err as { code?: unknown }).code, (err as Error).message).toBe(code);
    return err as pg.DatabaseError;
  }
  throw new Error(`Expected SQLSTATE ${code}, but the statement succeeded`);
}

/** The tenant audit tables (F-05): append-only, written only through definer functions. */
export const AUDIT_TABLES = ["audit_events", "audit_heads"];

/**
 * The job tables (F-20a, ADR-0050): reached only through definer functions, so the
 * generic loops skip them; `jobs.int.test.ts` tests their tenancy. `job_slots` is
 * the recorded relaxation of T2 (ADR-0051): a `tenant_id` without row-level security.
 */
export const JOB_TABLES = ["job_slots", "jobs"];

/** Test-only tables (F-20a RV6) are created by the test harness and named `zz_test_*`. */
const TEST_TABLE = /^zz_test_/;

/**
 * Tables in schema `app` that have a `tenant_id` column: the tenant tables.
 * The generic loops skip the audit tables unless asked; they have their own
 * expectations (F-05, Technical Plan §10). The job tables and test-only tables
 * are always skipped (F-20a).
 */
export async function tenantTables(
  client: pg.Client,
  options: { includeAppendOnly?: boolean } = {},
): Promise<string[]> {
  const result = await client.query<{ relname: string }>(`
    SELECT c.relname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app'
      AND c.relkind IN ('r', 'p')
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
      )
    ORDER BY c.relname`);
  return result.rows
    .map((row) => {
      if (!/^[a-z_][a-z0-9_]*$/.test(row.relname))
        throw new Error(`Unexpected table name ${row.relname}`);
      return row.relname;
    })
    .filter((name) => !JOB_TABLES.includes(name) && !TEST_TABLE.test(name))
    .filter((name) => options.includeAppendOnly === true || !AUDIT_TABLES.includes(name));
}

const AUDIT_TRIGGERS: [string, string][] = [
  ["audit_events", "audit_events_append_only_row"],
  ["audit_events", "audit_events_append_only_truncate"],
  ["platform_audit_events", "platform_audit_events_append_only_row"],
  ["platform_audit_events", "platform_audit_events_append_only_truncate"],
];

/**
 * Empties the four audit tables, as the superuser, in one transaction: the
 * append-only triggers are disabled for the TRUNCATE and re-enabled as ALWAYS
 * (a plain ENABLE would drop that setting), then the platform chain is opened
 * again. DDL is transactional, so a failure leaves no trigger disabled.
 */
export async function resetAudit(superuser: pg.Client): Promise<void> {
  await superuser.query("BEGIN");
  try {
    for (const [table, trigger] of AUDIT_TRIGGERS)
      await superuser.query(`ALTER TABLE app.${table} DISABLE TRIGGER ${trigger}`);
    try {
      await superuser.query(
        "TRUNCATE app.audit_events, app.audit_heads, app.platform_audit_events, app.platform_audit_head",
      );
    } finally {
      for (const [table, trigger] of AUDIT_TRIGGERS)
        await superuser.query(`ALTER TABLE app.${table} ENABLE ALWAYS TRIGGER ${trigger}`);
    }
    await superuser.query("SELECT app.audit_init_platform_chain()");
    await superuser.query("COMMIT");
  } catch (err) {
    await superuser.query("ROLLBACK");
    throw err;
  }
}
