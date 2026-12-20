// Synthetic test data (CLAUDE.md §5.2): tenants, sites and people under example.test; not real data.
/**
 * The F-31 integration tests' harness: a server over the real database, tenants
 * and members seeded as the platform and tenant roles, and sessions written as
 * rows (the authenticate step reads them as it reads any session). Sign-in with
 * real Keycloak tokens is covered by test/auth/sessions.int.test.ts; these tests
 * are about what the routes do once a session exists.
 */
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { hashSessionId } from "../../src/auth/session.js";
import { loadAuth } from "../../src/config.js";
import { createDb, type Db } from "../../src/db/index.js";
import { buildServer, type ServerOptions } from "../../src/server.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedGrant,
  seedMembership,
  seedPerson,
  seedSite,
  seedTenant,
} from "../db/fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "../db/support/connections.js";

export interface TestTenant {
  tenantId: string;
  orgId: string;
  siteIds: [string, string];
}

export type Role = "tenant_admin" | "site_manager" | "operator" | "analyst" | "viewer";

export interface UsersHarness {
  superuser: pg.Client;
  platform: pg.Client;
  db: Db;
  app: FastifyInstance;
  /** A tenant with two sites; `orgId` and `emailDomains` for one backed by a real organization. */
  tenant(options?: { orgId?: string; emailDomains?: string[] }): Promise<TestTenant>;
  /** A person with an email under example.test. */
  person(name?: string): Promise<{ personId: string; email: string }>;
  /** A member with one grant (site roles on `siteId`, default the first site). */
  member(
    t: TestTenant,
    role: Role | null,
    options?: { siteId?: string | null; status?: "active" | "suspended" | "invited" },
  ): Promise<{ personId: string; email: string }>;
  /** Headers of a fresh session in `t` for `personId`; `stepUp` gives the second factor. */
  headers(t: TestTenant, personId: string, stepUp?: boolean): Promise<Record<string, string>>;
  /**
   * Headers of a fresh platform session for `personId` (F-39), who must hold the
   * platform grant; `mfaAt` is the second factor's time (null: none).
   */
  platformSession(
    personId: string,
    options?: { mfaAt?: Date | null },
  ): Promise<Record<string, string>>;
  /** A console request: same-origin, with the given headers. */
  inject(options: InjectOptions): Promise<LightMyRequestResponse>;
  /** The tenant's audit rows of one action, newest last. */
  audits(tenantId: string, action: string): Promise<{ stage: string; details: unknown }[]>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** Quiet, except that server errors (level 50 and above) go to stderr, so a 500 explains itself. */
const quiet = () =>
  createLogger(
    "api",
    new Writable({
      write(chunk: Buffer, _e, cb) {
        const line = chunk.toString();
        if (/"level":(5|6)\d/.test(line)) process.stderr.write(line);
        cb();
      },
    }),
  );

export async function usersHarness(
  extra: Partial<
    Pick<ServerOptions, "now" | "routes" | "users" | "robots" | "live" | "logger" | "objectStore">
  > = {},
): Promise<UsersHarness> {
  const superuser = await connect("postgres");
  const platform = await connect("humanagi_platform");
  const db = createDb(dbConfig("humanagi_api"), { lockConnections: 2 });
  const app = await buildServer({
    config: { nodeEnv: "test", auth: loadAuth(process.env) },
    db,
    logger: quiet(),
    ...extra,
  });
  await app.ready();

  const inTenant = <T>(tenantId: string, fn: Parameters<Db["tx"]>[1]) =>
    db.tx(
      { tenantId, requestId: newRequestId(), actor: { kind: "system" } },
      fn,
      SEED,
    ) as Promise<T>;

  async function person(name = "Synthetic Person") {
    const personId = await seedPerson(platform, `${name} (synthetic)`);
    const email = `p-${randomUUID().slice(0, 8)}@example.test`;
    await platform.query("UPDATE app.persons SET email = $2 WHERE id = $1", [personId, email]);
    return { personId, email };
  }

  return {
    superuser,
    platform,
    db,
    app,
    async tenant(options = {}) {
      const orgId = options.orgId ?? `org-${randomUUID()}`;
      const tenantId = await seedTenant(platform, `Tenant ${orgId} (synthetic)`, orgId);
      if (options.emailDomains !== undefined) {
        await platform.query("UPDATE app.tenants SET email_domains = $2 WHERE id = $1", [
          tenantId,
          options.emailDomains,
        ]);
      }
      const siteIds = await inTenant<[string, string]>(tenantId, async (q) => [
        await seedSite(q, tenantId, "Plant 1"),
        await seedSite(q, tenantId, "Plant 2"),
      ]);
      return { tenantId, orgId, siteIds };
    },
    person,
    async member(t, role, options = {}) {
      const p = await person(role ?? "Member");
      await inTenant(t.tenantId, async (q) => {
        await seedMembership(q, t.tenantId, p.personId, options.status ?? "active");
        if (role !== null) {
          const siteId =
            role === "tenant_admin"
              ? null
              : options.siteId === undefined
                ? t.siteIds[0]
                : options.siteId;
          await seedGrant(q, t.tenantId, p.personId, role, siteId);
        }
      });
      return p;
    },
    async headers(t, personId, stepUp = false) {
      const cookie = randomUUID();
      const now = new Date();
      await db.sessionCreate({
        idHash: hashSessionId(cookie),
        personId,
        authority: "tenant",
        tenantId: t.tenantId,
        orgAlias: "test-org",
        kcSid: randomUUID(),
        stepUpAt: stepUp ? now : null,
        now,
        expiresAt: new Date(now.getTime() + 3_600_000),
      });
      return { cookie: `__Host-hf_session=${cookie}`, "x-hf-context": `tenant:${t.tenantId}` };
    },
    async platformSession(personId, options = {}) {
      const cookie = randomUUID();
      const now = new Date();
      await db.sessionCreate({
        idHash: hashSessionId(cookie),
        personId,
        authority: "platform",
        tenantId: null,
        orgAlias: null,
        kcSid: randomUUID(),
        stepUpAt: options.mfaAt === undefined ? now : options.mfaAt,
        now,
        expiresAt: new Date(now.getTime() + 3_600_000),
      });
      return { cookie: `__Host-hf_session=${cookie}`, "x-hf-context": "platform" };
    },
    inject(options) {
      return app.inject({
        ...options,
        headers: { ...options.headers, "sec-fetch-site": "same-origin" },
      });
    },
    async audits(tenantId, action) {
      const result = await superuser.query<{ stage: string; details: unknown }>(
        "SELECT stage, details FROM app.audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY seq",
        [tenantId, action],
      );
      return result.rows;
    },
    async reset() {
      await resetTenantTables(superuser);
    },
    async close() {
      await app.close();
      await db.close();
      await platform.end();
      await superuser.end();
    },
  };
}
