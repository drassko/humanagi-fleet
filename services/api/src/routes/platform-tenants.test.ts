// Synthetic test data: not real people or tenants (CLAUDE.md §5.2).
/**
 * The super admin's tenant routes over the in-memory database and a scripted
 * broker (F-39 plan item 33): access, the checks before the broker call, the
 * refusal mapping, the 503 and 504 answers, and the code handling. The same
 * routes against PostgreSQL and Keycloak are in
 * test/users/platform-tenants.int.test.ts.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES, type ProblemSlug } from "../plugins/problem.js";
import {
  BrokerTimeout,
  BrokerUnavailable,
  ProvisionRefusedError,
} from "../provision/broker-client.js";
import type { RefusalCode } from "../provision/refused.js";
import { buildServer } from "../server.js";
import {
  FakeBroker,
  FakeDb,
  fakePlatformSession,
  fakeTenantSession,
  TEST_AUTH,
} from "../testing/fakes.js";
import { refusalProblem } from "./platform-tenants.js";

const NOW = new Date("2026-12-17T10:00:00Z");
const TENANT = "00000000-0000-4000-8000-0000000000a1";

let app: FastifyInstance;
let db: FakeDb;
let broker: FakeBroker;

async function build(withBroker = true) {
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
    users: withBroker ? { broker } : {},
  });
  await app.ready();
}

beforeEach(async () => {
  db = new FakeDb();
  broker = new FakeBroker();
  await build();
});

afterEach(async () => {
  await app.close();
});

const superAdmin = (stepUp = true) =>
  fakePlatformSession(db, { stepUpAt: stepUp ? NOW : null, now: NOW });
const admin = { email: "Ana@Plant.Example.test", firstName: "Ana", lastName: "Admin" };
const createBody = (over: object = {}) => ({
  name: "Synthetic Plant",
  alias: "synthetic-plant",
  emailDomains: ["Plant.Example.test"],
  admin,
  ...over,
});
const create = (headers: Record<string, string>, payload: object = createBody()) =>
  app.inject({ method: "POST", url: "/v1/platform/tenants", headers, payload });
const invite = (headers: Record<string, string>, payload: object = { admin, reason: null }) =>
  app.inject({ method: "POST", url: `/v1/platform/tenants/${TENANT}/admins`, headers, payload });
const list = (headers: Record<string, string>) =>
  app.inject({ method: "GET", url: "/v1/platform/tenants", headers });

const typeOf = (slug: ProblemSlug) => PROBLEM_TYPES[slug].type;

describe("access", () => {
  it("answers 401 without a session", async () => {
    const res = await list({ "sec-fetch-site": "same-origin" });
    expect(res.statusCode).toBe(401);
  });

  it("refuses a tenant session", async () => {
    const { tenantId } = db.addTenant("Tenant (synthetic)");
    const t = fakeTenantSession(db, {
      tenantId,
      grants: [{ role: "tenant_admin", siteId: null }],
      stepUpAt: NOW,
      now: NOW,
    });
    for (const res of [await list(t.headers), await create(t.headers)]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ type: typeOf("wrong-authority") });
    }
    expect(broker.calls).toEqual([]);
  });

  it("asks a platform session without a fresh second factor for a step-up", async () => {
    const s = superAdmin(false);
    for (const res of [await list(s.headers), await create(s.headers), await invite(s.headers)]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ type: typeOf("step-up-required") });
    }
    expect(broker.calls).toEqual([]);
  });
});

describe("GET /v1/platform/tenants", () => {
  it("answers the broker's tenants sorted by name, under the request ID", async () => {
    const row = {
      status: "active" as const,
      emailDomains: ["x.example.test"],
      createdAt: "2026-12-16T09:00:00.000Z",
      awaitingFirstAdmin: false,
    };
    broker.answers.listTenants = () => [
      { ...row, tenantId: TENANT, name: "Zeta (synthetic)", alias: "zeta" },
      {
        ...row,
        tenantId: "00000000-0000-4000-8000-0000000000a2",
        name: "Alpha (synthetic)",
        alias: null,
        status: "provisioning",
        awaitingFirstAdmin: true,
      },
    ];
    const res = await app.inject({
      method: "GET",
      url: "/v1/platform/tenants",
      headers: { ...superAdmin().headers, "x-request-id": "req-list-1" },
    });
    expect(res.statusCode).toBe(200);
    const items = res.json<{ items: { name: string; alias: string | null }[] }>().items;
    expect(items.map((t) => t.name)).toEqual(["Alpha (synthetic)", "Zeta (synthetic)"]);
    expect(items[0]).toMatchObject({
      alias: null,
      status: "provisioning",
      awaitingFirstAdmin: true,
    });
    expect(broker.calls).toEqual([{ verb: "listTenants", args: { requestId: "req-list-1" } }]);
  });
});

describe("POST /v1/platform/tenants", () => {
  it("normalizes the domains and email, calls the broker as the super admin, and answers the code with no-store", async () => {
    const s = superAdmin();
    const res = await app.inject({
      method: "POST",
      url: "/v1/platform/tenants",
      headers: { ...s.headers, "x-request-id": "req-create-1" },
      payload: createBody({ emailDomains: ["Plant.Example.test.", "bücher.example"] }),
    });
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({
      tenantId: TENANT,
      link: "https://console.example.test/v1/auth/login?intent=tenant&org=synthetic-plant",
      code: "FAKECODEABCDEFGHJKLM",
      invitedUntil: "2026-12-23T10:00:00.000Z",
    });
    expect(broker.calls).toEqual([
      {
        verb: "createTenant",
        args: {
          requestId: "req-create-1",
          actorId: s.personId,
          name: "Synthetic Plant",
          alias: "synthetic-plant",
          emailDomains: ["plant.example.test", "xn--bcher-kva.example"],
          admin: { ...admin, email: "ana@plant.example.test" },
        },
      },
    ]);
  });

  it("answers no code, and no no-store, for an existing account", async () => {
    broker.answers.createTenant = () => ({
      tenantId: TENANT,
      personId: "00000000-0000-4000-8000-0000000000b1",
      link: "https://console.example.test/v1/auth/login",
      code: null,
      invitedUntil: "2026-12-23T10:00:00.000Z",
    });
    const res = await create(superAdmin().headers);
    expect(res.statusCode).toBe(201);
    expect(res.json()).not.toHaveProperty("code");
    expect(res.headers["cache-control"]).toBeUndefined();
  });

  it("refuses an invalid or duplicate domain with 400 before the broker", async () => {
    const s = superAdmin();
    for (const emailDomains of [["localhost"], ["plant.example.test", "PLANT.example.test."]]) {
      const res = await create(s.headers, createBody({ emailDomains }));
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ type: typeOf("validation") });
    }
    expect((await create(s.headers, createBody({ alias: "Bad Alias" }))).statusCode).toBe(400);
    expect((await create(s.headers, createBody({ emailDomains: [] }))).statusCode).toBe(400);
    expect(broker.calls).toEqual([]);
  });

  it("refuses an admin email that holds a platform grant with 403 forbidden", async () => {
    db.platformEmails.add("ana@plant.example.test");
    const res = await create(superAdmin().headers);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      type: typeOf("forbidden"),
      detail: "This person cannot be invited.",
    });
    expect(broker.calls).toEqual([]);
  });

  it("answers 429 with Retry-After on the 21st create or invite in an hour", async () => {
    const s = superAdmin();
    for (let i = 0; i < 10; i++) {
      expect((await create(s.headers)).statusCode).toBe(201);
      expect((await invite(s.headers)).statusCode).toBe(201);
    }
    const res = await create(s.headers);
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("3600");
    expect(broker.calls).toHaveLength(20);
  });

  it("maps each refusal to its problem type", async () => {
    const s = superAdmin();
    const cases: [RefusalCode, ProblemSlug, number][] = [
      ["alias-taken", "alias-taken", 409],
      ["name-taken", "name-taken", 409],
      ["tenant-exists", "tenant-exists", 409],
      ["domains-differ", "domains-differ", 409],
      ["domain-taken", "domain-taken", 409],
      ["email-domain-not-allowed", "email-domain-not-allowed", 403],
      ["pending-elsewhere", "pending-elsewhere", 409],
      ["in-progress", "provisioning-in-progress", 409],
      ["email-invalid", "validation", 400],
    ];
    for (const [code, slug, status] of cases) {
      broker.answers.createTenant = () => {
        throw new ProvisionRefusedError(code);
      };
      const res = await create(s.headers);
      expect([code, res.statusCode]).toEqual([code, status]);
      expect(res.json()).toMatchObject({ type: typeOf(slug) });
    }
  });

  it("answers 500 for a refusal only the command line reaches", async () => {
    broker.answers.createTenant = () => {
      throw new ProvisionRefusedError("account-exists");
    };
    expect((await create(superAdmin().headers)).statusCode).toBe(500);
  });

  it("answers 504 provisioning-timeout when api gives up waiting", async () => {
    broker.answers.createTenant = () => {
      throw new BrokerTimeout("timed out");
    };
    const res = await create(superAdmin().headers);
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({
      type: typeOf("provisioning-timeout"),
      detail: "The setup may still be running. Refresh the list before trying again.",
    });
  });

  it("answers 503 provisioning-unavailable, with the broker's Retry-After when it gave one", async () => {
    const s = superAdmin();
    broker.answers.createTenant = () => {
      throw new BrokerUnavailable("lock pool full", { retryAfter: 5 });
    };
    const busy = await create(s.headers);
    expect(busy.statusCode).toBe(503);
    expect(busy.json()).toMatchObject({ type: typeOf("provisioning-unavailable") });
    expect(busy.headers["retry-after"]).toBe("5");

    broker.answers.createTenant = () => {
      throw new BrokerUnavailable("connection refused");
    };
    const down = await create(s.headers);
    expect(down.statusCode).toBe(503);
    expect(down.headers["retry-after"]).toBeUndefined();
  });

  it("answers 503 on every route when no broker is configured", async () => {
    await app.close();
    await build(false);
    const s = superAdmin();
    for (const res of [await list(s.headers), await create(s.headers), await invite(s.headers)]) {
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ type: typeOf("provisioning-unavailable") });
    }
  });
});

describe("POST /v1/platform/tenants/:tenantId/admins", () => {
  it("re-invites the first admin with the reason, and answers the code with no-store", async () => {
    const s = superAdmin();
    const res = await app.inject({
      method: "POST",
      url: `/v1/platform/tenants/${TENANT}/admins`,
      headers: { ...s.headers, "x-request-id": "req-invite-1" },
      payload: { admin, reason: "Recover the first admin's code after a timeout" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({
      membershipId: "00000000-0000-4000-8000-0000000000c1",
      link: "https://console.example.test/v1/auth/login?intent=tenant",
      code: "FAKECODE2ABCDEFGHJKL",
      invitedUntil: "2026-12-23T10:00:00.000Z",
    });
    expect(broker.calls[0]).toEqual({
      verb: "inviteTenantAdmin",
      args: {
        requestId: "req-invite-1",
        actorId: s.personId,
        tenantId: TENANT,
        reason: "Recover the first admin's code after a timeout",
        admin: { ...admin, email: "ana@plant.example.test" },
      },
    });
  });

  it("requires the reason field, null or 1–500 characters; an empty reason is read as null", async () => {
    const s = superAdmin();
    expect((await invite(s.headers, { admin })).statusCode).toBe(400);
    expect((await invite(s.headers, { admin, reason: "x".repeat(501) })).statusCode).toBe(400);
    expect(broker.calls).toEqual([]);
    // Fastify's validator coerces types: "" matches the null branch first.
    expect((await invite(s.headers, { admin, reason: "" })).statusCode).toBe(201);
    expect(broker.calls[0]?.args).toMatchObject({ reason: null });
    broker.calls = [];
    const bad = await app.inject({
      method: "POST",
      url: "/v1/platform/tenants/not-a-uuid/admins",
      headers: s.headers,
      payload: { admin, reason: null },
    });
    expect(bad.statusCode).toBe(400);
    expect(broker.calls).toEqual([]);
  });

  it("maps the invite's refusals, with in-progress as invitation-in-progress", async () => {
    const s = superAdmin();
    const cases: [RefusalCode, ProblemSlug, number][] = [
      ["tenant-not-found", "not-found", 404],
      ["tenant-not-active", "tenant-not-active", 409],
      ["tenant-has-admins", "tenant-has-admins", 409],
      ["pending-elsewhere", "pending-elsewhere", 409],
      ["email-domain-not-allowed", "email-domain-not-allowed", 403],
      ["in-progress", "invitation-in-progress", 409],
    ];
    for (const [code, slug, status] of cases) {
      broker.answers.inviteTenantAdmin = () => {
        throw new ProvisionRefusedError(code);
      };
      const res = await invite(s.headers);
      expect([code, res.statusCode]).toEqual([code, status]);
      expect(res.json()).toMatchObject({ type: typeOf(slug) });
    }
  });
});

describe("refusalProblem", () => {
  it("maps in-progress per route and the command-line codes to none", () => {
    expect(refusalProblem("in-progress", "create")).toBe("provisioning-in-progress");
    expect(refusalProblem("in-progress", "invite")).toBe("invitation-in-progress");
    expect(refusalProblem("person-ambiguous", "create")).toBeNull();
  });
});
