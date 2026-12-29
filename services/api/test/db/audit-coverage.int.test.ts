// Route coverage (F-05, Technical Plan §5): every state-changing route has a
// driver, and each driver's request committed the action its route declares.
// The commit check in db.tx already refuses a change without any entry; this
// test adds that the entry is the declared one. A fixture route that writes a
// different action, on a server built only inside its own test, proves the
// check can fail.
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { FastifyInstance, InjectOptions } from "fastify";
import type pg from "pg";
import { Type } from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actionSpec, withTestActions, type AuditAction } from "../../src/audit/actions.js";
import { hashSessionId } from "../../src/auth/session.js";
import { createDb, type Db } from "../../src/db/index.js";
import { listRoutes, type RegisteredRoute } from "../../src/plugins/route-registry.js";
import { buildServer } from "../../src/server.js";
import { FakeBroker } from "../../src/testing/fakes.js";
import { loadAuth } from "../../src/config.js";
import {
  resetTenantTables,
  SEED,
  seedRobot,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { ROUTE_DRIVERS, type DriverHarness } from "./support/audit-drivers.js";
import { connect, dbConfig } from "./support/connections.js";
import { assignKit, ensureLaunchCatalogue, seedKit } from "./support/sensors.js";
import { publishSeedVersion, seedMapSite, seedRoutableSite } from "./support/maps.js";
import { makeTestCa } from "@humanagi/robot-identity/testing";
import { robotSigner } from "../../src/robots/signer.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  await ensureLaunchCatalogue(superuser);
  // New invitees of tenant A use example.test (F-31 decision 19).
  await platform.query("UPDATE app.tenants SET email_domains = '{example.test}' WHERE id = $1", [
    seed.A.tenantId,
  ]);
});

afterAll(async () => {
  await db.close();
  await platform.end();
  await superuser.end();
});

const quiet = () =>
  createLogger(
    "api",
    new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  );

function harness(app: FastifyInstance): DriverHarness {
  return {
    app,
    tenantId: seed.A.tenantId,
    seed,
    async headers(personId: string, stepUp = false) {
      const cookie = randomUUID();
      const now = new Date();
      await db.sessionCreate({
        idHash: hashSessionId(cookie),
        personId,
        authority: "tenant",
        tenantId: seed.A.tenantId,
        orgAlias: "driver-org",
        kcSid: randomUUID(),
        stepUpAt: stepUp ? now : null,
        now,
        expiresAt: new Date(now.getTime() + 3_600_000),
      });
      return { cookie: `__Host-hf_session=${cookie}`, "x-hf-context": `tenant:${seed.A.tenantId}` };
    },
    seedKit: async () => assignKit(platform, await seedKit(superuser), seed.A.tenantId),
    seedMapSite: async () =>
      (await seedMapSite(superuser, db, seed.A.tenantId, seed.persons.p1)).siteId,
    // F-15a: a site whose current version is published, and a robot there.
    seedPublishedMapSite: async () => {
      const { siteId } = await seedMapSite(superuser, db, seed.A.tenantId, seed.persons.p1);
      const number = await publishSeedVersion(
        superuser,
        db,
        seed.A.tenantId,
        seed.persons.p1,
        siteId,
      );
      const { robotId } = await db.tx(
        { tenantId: seed.A.tenantId, requestId: `seed-${randomUUID()}`, actor: { kind: "system" } },
        (q) =>
          seedRobot(q, seed.A.tenantId, siteId, seed.persons.p1, `Q-${randomUUID().slice(0, 6)}`),
        SEED,
      );
      return { siteId, number, robotId };
    },
    // F-17a: a site with a POI and ready travel tables.
    seedRoutableSite: () => seedRoutableSite(superuser, db, seed.A.tenantId, seed.persons.p1),
    // Drivers act as the console: same-origin requests (the CSRF guard, F-04 §4).
    inject: (options: InjectOptions, requestId: string) =>
      app.inject({
        ...options,
        headers: { ...options.headers, "sec-fetch-site": "same-origin", "x-request-id": requestId },
      }),
  };
}

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const key = (r: RegisteredRoute) => `${r.method} ${r.url}`;

/** Throws unless the request committed the route's declared action with its target kind. */
async function assertAudited(route: RegisteredRoute, tenantId: string, requestId: string) {
  if (route.audit === undefined || route.audit === "none") return;
  const action = route.audit.action;
  const targetKind = actionSpec(action)?.targetKind;
  const result = await superuser.query<{ action: string; target_kind: string }>(
    "SELECT action, target_kind FROM app.audit_events WHERE tenant_id = $1 AND request_id = $2",
    [tenantId, requestId],
  );
  if (!result.rows.some((r) => r.action === action && r.target_kind === targetKind)) {
    throw new Error(`${key(route)} did not commit its declared action ${action}`);
  }
}

/** Synthetic object-store settings: the signer only computes links (F-12 §9, F-13 §6). */
const SYNTHETIC_OBJECT_STORE = {
  endpoint: "https://objectstore:9000",
  bucket: "humanagi",
  accessKey: "access-synthetic",
  secretKey: "secret-synthetic",
};

/** A signer over an in-memory test robot CA (F-07). */
async function testSigner() {
  const ca = await makeTestCa();
  return robotSigner({
    intermediatePem: ca.intermediatePem,
    intermediateKeyPem: ca.signing.keyPem,
    rootPem: ca.rootPem,
  });
}

describe("route coverage", () => {
  it("every state-changing route has a driver that commits its declared action", async () => {
    const app = await buildServer({
      config: { nodeEnv: "test", auth: loadAuth(process.env) },
      db,
      logger: quiet(),
      // F-31's invitation routes call the broker; a scripted one needs no Keycloak.
      users: { broker: new FakeBroker() },
      // F-07: enrollment needs a robot CA; one made in memory.
      robots: { signer: await testSigner() },
      // F-13: map imports sign an upload; signing opens no connection.
      objectStore: SYNTHETIC_OBJECT_STORE,
    });
    try {
      await app.ready();
      const routes = listRoutes(app).filter(
        (r) => STATE_CHANGING.has(r.method) && r.audit !== "none",
      );
      for (const route of routes) {
        const driver = ROUTE_DRIVERS[key(route)];
        if (driver === undefined)
          throw new Error(`Add a driver for ${key(route)} to audit-drivers.ts`);
        const { requestId } = await driver(harness(app));
        await assertAudited(route, seed.A.tenantId, requestId);
      }
    } finally {
      await app.close();
    }
  });

  it("fails for a route that commits a different action than it declares", async () => {
    const declared = "test.item.updated" as AuditAction;
    const written = "test.other.updated" as AuditAction;
    const spec = { targetKind: "test_item", stages: ["done"] as const, details: Type.Object({}) };
    await withTestActions({ [declared]: spec, [written]: spec }, async () => {
      // The fixture route builds its tenant context from its own body: test code only.
      const app = await buildServer({
        config: { nodeEnv: "test", auth: loadAuth(process.env) },
        db,
        logger: quiet(),
        routes: (a) => {
          a.post<{ Body: { tenantId: string; action: AuditAction } }>(
            "/v1/test/coverage",
            { config: { auth: "public", audit: { action: declared } } },
            async (request) => {
              await db.tx(
                {
                  tenantId: request.body.tenantId,
                  requestId: request.id,
                  actor: { kind: "system" },
                },
                (q) => {
                  q.audit({ action: request.body.action, target: { kind: "test_item" } });
                  return Promise.resolve();
                },
              );
              return { ok: true };
            },
          );
        },
      });
      try {
        const route = listRoutes(app).find((r) => r.url === "/v1/test/coverage");
        if (route === undefined) throw new Error("fixture route not registered");
        const h = harness(app);
        const send = async (action: AuditAction) => {
          const requestId = randomUUID();
          const res = await h.inject(
            {
              method: "POST",
              url: "/v1/test/coverage",
              payload: { tenantId: seed.A.tenantId, action },
            },
            requestId,
          );
          expect(res.statusCode).toBe(200);
          return requestId;
        };
        // Writing the declared action passes; writing another fails the check.
        await assertAudited(route, seed.A.tenantId, await send(declared));
        await expect(assertAudited(route, seed.A.tenantId, await send(written))).rejects.toThrow(
          "did not commit its declared action test.item.updated",
        );
      } finally {
        await app.close();
      }
    });
  });
});
