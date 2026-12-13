// Connections for the database tests. They run in the api-test container on the
// internal network (rule 14); every connection uses TLS with verify-full.
import { readFileSync } from "node:fs";
import pg from "pg";
import { expect } from "vitest";
import type { DbConfig } from "../../../src/config.js";

export type TestRole = "postgres" | "humanagi_api" | "humanagi_platform";

const PASSWORD_VARIABLE: Record<TestRole, string> = {
  postgres: "TEST_SUPERUSER_PASSWORD",
  humanagi_api: "API_DB_PASSWORD",
  humanagi_platform: "PLATFORM_DB_PASSWORD",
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

/** Tables in schema `app` that have a `tenant_id` column: the tenant tables. */
export async function tenantTables(client: pg.Client): Promise<string[]> {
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
  return result.rows.map((row) => {
    if (!/^[a-z_][a-z0-9_]*$/.test(row.relname))
      throw new Error(`Unexpected table name ${row.relname}`);
    return row.relname;
  });
}
