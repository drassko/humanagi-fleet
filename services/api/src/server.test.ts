import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import { withTestActions } from "./audit/actions.js";
import { NO_AUDIT_ROUTES } from "./audit/no-audit-routes.js";
import {
  AuditEntryInvalid,
  AuditMissing,
  AuditWriteFailed,
  CommitOutcomeUnknown,
  LockPoolBusy,
  TransactionControlRefused,
} from "./db/errors.js";
import {
  COMMIT_UNKNOWN_DETAIL,
  INTERNAL_DETAIL,
  PROBLEM_TYPES,
  ProblemError,
  RETRY_DETAIL,
} from "./plugins/problem.js";
import { listRoutes } from "./plugins/route-registry.js";
import { buildServer, type ServerOptions } from "./server.js";
import { FakeDb, FakeOidc, TEST_AUTH } from "./testing/fakes.js";

/** What the console's own fetches carry; the CSRF guard needs it on state-changing requests. */
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      cb();
    },
  });
  return { lines, logger: createLogger("api", stream) };
}

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

// The POST test routes below write nothing; they join the reviewed "none" list.
const TEST_NO_AUDIT = [
  ...NO_AUDIT_ROUTES,
  ...["/v1/test/validate", "/v1/test/json", "/v1/test/declared", "/v1/test/fail"].map((url) => ({
    method: "POST",
    url,
    reason: "test route that writes nothing",
  })),
];

async function build(overrides: Partial<ServerOptions> = {}) {
  const { lines, logger } = capture();
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db: new FakeDb(),
    oidc: new FakeOidc(),
    logger,
    noAuditRoutes: TEST_NO_AUDIT,
    ...overrides,
  });
  await app.ready();
  return { app, lines };
}

describe("health", () => {
  it("GET /v1/health returns 200", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("GET /v1/ready returns 200 when the database answers", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/v1/ready" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ready" });
  });

  it("GET /v1/ready returns a 503 problem when the database does not answer", async () => {
    const db = new FakeDb();
    db.ping = () => Promise.reject(new Error("down"));
    const { app } = await build({ db });
    const res = await app.inject({ method: "GET", url: "/v1/ready" });
    expect(res.statusCode).toBe(503);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(res.json()).toMatchObject({
      type: PROBLEM_TYPES["service-unavailable"].type,
      status: 503,
    });
  });

  it("GET /v1/ready returns 503 once shutdown starts", async () => {
    const { app } = await build();
    app.lifecycle.shuttingDown = true;
    const res = await app.inject({ method: "GET", url: "/v1/ready" });
    expect(res.statusCode).toBe(503);
  });
});

describe("problems", () => {
  it("an unknown path gives a 404 problem with the request ID", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/v1/does-not-exist" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    const body = res.json<Record<string, unknown>>();
    expect(body).toMatchObject({
      type: "urn:humanagi:problem:not-found",
      title: "Not found",
      status: 404,
    });
    expect(body.request_id).toBe(res.headers["x-request-id"]);
  });

  it("a thrown error gives a 500 with a fixed detail and no part of its message", async () => {
    const secret = "postgres://u:hunter2-secret@db/x";
    const { app, lines } = await build({
      routes: (a) => {
        a.get("/v1/test/boom", { config: { auth: "public", audit: "none" } }, () => {
          throw new Error(`connection failed: ${secret}`);
        });
      },
    });
    const res = await app.inject({ method: "GET", url: "/v1/test/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      type: PROBLEM_TYPES.internal.type,
      detail: INTERNAL_DETAIL,
    });
    expect(res.body).not.toContain("hunter2");
    expect(res.body).not.toContain("connection failed");
    expect(lines.some((l) => l.message === "request failed")).toBe(true);
  });

  it("a validation failure gives the validation problem with the failing fields", async () => {
    const { app } = await build({
      routes: (a) => {
        a.post(
          "/v1/test/validate",
          {
            config: { auth: "public", audit: "none" },
            schema: {
              body: {
                type: "object",
                required: ["name"],
                properties: { name: { type: "string" } },
              },
            },
          },
          () => ({ ok: true }),
        );
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/test/validate",
      headers: SAME_ORIGIN,
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ type: string; errors: { path: string; message: string }[] }>();
    expect(body.type).toBe(PROBLEM_TYPES.validation.type);
    expect(body.errors.length).toBe(1);
    expect(body.errors[0]?.path).toBe("body");
    expect(body.errors[0]?.message).toContain("name");
  });

  it("malformed JSON gives a bad-request problem, not a 500", async () => {
    const { app } = await build({
      routes: (a) => {
        a.post("/v1/test/json", { config: { auth: "public", audit: "none" } }, () => ({
          ok: true,
        }));
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/test/json",
      headers: { ...SAME_ORIGIN, "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["bad-request"].type, status: 400 });
  });

  it("the F-13 map problems carry their reasons", async () => {
    const reasons = [
      { code: "bad_neighbour", detail: "Node 3 lists 9, which does not exist.", nodes: [3, 9] },
      { code: "replaced_map", detail: "Make that Map current first." },
    ];
    const { app } = await build({
      routes: (a) => {
        a.get("/v1/test/refused", { config: { auth: "public", audit: "none" } }, () => {
          throw new ProblemError("map-import-refused", undefined, reasons);
        });
        a.get("/v1/test/in-progress", { config: { auth: "public", audit: "none" } }, () => {
          throw new ProblemError("import-in-progress", "Started by A. Person at 10:42.");
        });
        a.get("/v1/test/current", { config: { auth: "public", audit: "none" } }, () => {
          throw new ProblemError("already-current");
        });
      },
    });
    const refused = await app.inject({ method: "GET", url: "/v1/test/refused" });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      type: "urn:humanagi:problem:map-import-refused",
      status: 422,
      reasons,
    });
    const inProgress = await app.inject({ method: "GET", url: "/v1/test/in-progress" });
    expect(inProgress.statusCode).toBe(409);
    expect(inProgress.json()).toMatchObject({
      type: "urn:humanagi:problem:import-in-progress",
      detail: "Started by A. Person at 10:42.",
    });
    expect(inProgress.json()).not.toHaveProperty("reasons");
    const current = await app.inject({ method: "GET", url: "/v1/test/current" });
    expect(current.statusCode).toBe(409);
    expect(current.json()).toMatchObject({ type: "urn:humanagi:problem:already-current" });
  });
});

describe("request IDs", () => {
  it("echoes a valid incoming X-Request-Id", async () => {
    const { app } = await build();
    const res = await app.inject({
      method: "GET",
      url: "/v1/health",
      headers: { "x-request-id": "abc-123" },
    });
    expect(res.headers["x-request-id"]).toBe("abc-123");
    expect(res.headers["x-correlation-id"]).toBe("abc-123");
  });

  it("logs one line per request with both IDs and no query string", async () => {
    const { app, lines } = await build({
      routes: (a) => {
        a.get("/v1/test/logged", { config: { auth: "public", audit: "none" } }, () => ({
          ok: true,
        }));
      },
    });
    await app.inject({
      method: "GET",
      url: "/v1/test/logged?token=abc123",
      headers: { "x-request-id": "req-7", "x-correlation-id": "corr-7" },
    });
    const completed = lines.filter((l) => l.message === "request completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      request_id: "req-7",
      correlation_id: "corr-7",
      method: "GET",
      path: "/v1/test/logged",
      status_code: 200,
    });
    expect(JSON.stringify(lines)).not.toContain("abc123");
  });

  it("replaces an invalid incoming X-Request-Id with a UUID", async () => {
    const { app } = await build();
    const res = await app.inject({
      method: "GET",
      url: "/v1/health",
      headers: { "x-request-id": "bad id with spaces" },
    });
    expect(res.headers["x-request-id"]).toMatch(UUID);
  });

  it("keeps a valid X-Correlation-Id and replaces an invalid one", async () => {
    const { app } = await build();
    const kept = await app.inject({
      method: "GET",
      url: "/v1/health",
      headers: { "x-correlation-id": "corr-1" },
    });
    expect(kept.headers["x-correlation-id"]).toBe("corr-1");
    const replaced = await app.inject({
      method: "GET",
      url: "/v1/health",
      headers: { "x-correlation-id": "x".repeat(65) },
    });
    expect(replaced.headers["x-correlation-id"]).toMatch(UUID);
  });
});

describe("route registry", () => {
  it("refuses to start with a POST route that does not declare config.audit", async () => {
    await expect(
      build({
        routes: (a) => {
          a.post("/v1/test/undeclared", { config: { auth: "public" } }, () => ({ ok: true }));
        },
      }),
    ).rejects.toThrow("Route POST /v1/test/undeclared must declare config.audit");
  });

  it("starts with a POST route that declares audit 'none', and lists it", async () => {
    const { app } = await build({
      routes: (a) => {
        a.post("/v1/test/declared", { config: { auth: "public", audit: "none" } }, () => ({
          ok: true,
        }));
      },
    });
    expect(listRoutes(app)).toContainEqual({
      method: "POST",
      url: "/v1/test/declared",
      audit: "none",
      auth: "public",
    });
  });

  // F-05, Technical Plan §5.
  it("refuses a POST route that declares 'none' but is not in the reviewed list", async () => {
    await expect(
      build({
        routes: (a) => {
          a.post("/v1/test/unlisted", { config: { auth: "public", audit: "none" } }, () => ({
            ok: true,
          }));
        },
      }),
    ).rejects.toThrow('declares audit "none" but is not in NO_AUDIT_ROUTES');
  });

  it("refuses a route that declares an action outside the closed list", async () => {
    await expect(
      build({
        routes: (a) => {
          a.post(
            "/v1/test/unknown",
            { config: { auth: "public", audit: { action: "site.renamed.now" } } },
            () => ({
              ok: true,
            }),
          );
        },
      }),
    ).rejects.toThrow("declares an unknown audit action site.renamed.now");
  });

  it("starts with a route that declares a listed action, and with a test action while it is added", async () => {
    await build({
      routes: (a) => {
        a.post(
          "/v1/test/listed",
          { config: { auth: "public", audit: { action: "audit.chain.opened" } } },
          () => ({
            ok: true,
          }),
        );
      },
    });
    await withTestActions(
      {
        "test.item.updated": {
          targetKind: "test_item",
          stages: ["done"],
          details: Type.Object({}),
        },
      },
      async () => {
        await app?.close();
        await build({
          routes: (a) => {
            a.post(
              "/v1/test/item",
              { config: { auth: "public", audit: { action: "test.item.updated" } } },
              () => ({
                ok: true,
              }),
            );
          },
        });
      },
    );
  });

  it("lets a GET route declare 'none' without a list entry", async () => {
    const { app } = await build({
      noAuditRoutes: NO_AUDIT_ROUTES,
      routes: (a) => {
        a.get("/v1/test/read", { config: { auth: "public", audit: "none" } }, () => ({ ok: true }));
      },
    });
    expect((await app.inject({ method: "GET", url: "/v1/test/read" })).statusCode).toBe(200);
  });
});

describe("audit errors (F-05, Technical Plan §9)", () => {
  const failingWith = (error: Error) => (a: FastifyInstance) => {
    a.post("/v1/test/fail", { config: { auth: "public", audit: "none" } }, () => {
      throw error;
    });
  };
  const send = (a: FastifyInstance) =>
    a.inject({ method: "POST", url: "/v1/test/fail", headers: SAME_ORIGIN });
  const pgError = (code: string) => Object.assign(new Error("db said no"), { code });

  it("CommitOutcomeUnknown gives a 500 saying the change may or may not have been saved", async () => {
    const { app } = await build({ routes: failingWith(new CommitOutcomeUnknown("lost")) });
    const res = await send(app);
    expect(res.statusCode).toBe(500);
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(res.json()).toMatchObject({
      type: PROBLEM_TYPES.internal.type,
      detail: COMMIT_UNKNOWN_DETAIL,
    });
  });

  it("the last-admin trigger's error gives 409 last-admin (F-31)", async () => {
    const lastAdmin = Object.assign(new Error("no admin left"), {
      code: "P0001",
      hint: "humanagi:last-admin",
    });
    const { app } = await build({ routes: failingWith(lastAdmin) });
    const res = await send(app);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["last-admin"].type });
  });

  it("a full email-lock pool gives a 503 with Retry-After 5 (F-31)", async () => {
    const { app } = await build({ routes: failingWith(new LockPoolBusy("full")) });
    const res = await send(app);
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["service-unavailable"].type });
  });

  it("a retryable cause behind AuditWriteFailed, or a retryable database error, gives a 503 with Retry-After", async () => {
    for (const error of [
      new AuditWriteFailed("append failed", { cause: pgError("55P03") }),
      pgError("40001"),
      new Error("Connection terminated unexpectedly"),
    ]) {
      const { app } = await build({ routes: failingWith(error) });
      const res = await send(app);
      expect(res.statusCode).toBe(503);
      expect(res.headers["retry-after"]).toBe("2");
      expect(res.json()).toMatchObject({
        type: PROBLEM_TYPES["service-unavailable"].type,
        detail: RETRY_DETAIL,
      });
      await app.close();
    }
  });

  it("other audit errors give a 500, logged with audit_error and the class name", async () => {
    for (const error of [
      new AuditWriteFailed("append failed", { cause: pgError("23514") }),
      new AuditMissing("no entry"),
      new AuditEntryInvalid("bad entry"),
      new TransactionControlRefused("commit"),
    ]) {
      const { app, lines } = await build({ routes: failingWith(error) });
      const res = await send(app);
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ detail: INTERNAL_DETAIL });
      expect(lines.some((l) => l["audit_error"] === error.name)).toBe(true);
      await app.close();
    }
  });
});

describe("rate limiting", () => {
  const limited = (a: FastifyInstance) => {
    a.get(
      "/v1/test/limited",
      { config: { auth: "public", audit: "none", rateLimit: { max: 1, timeWindow: 60_000 } } },
      () => ({ ok: true }),
    );
  };

  it("gives a 429 problem with Retry-After over the limit", async () => {
    const { app } = await build({ routes: limited });
    expect((await app.inject({ method: "GET", url: "/v1/test/limited" })).statusCode).toBe(200);
    const res = await app.inject({ method: "GET", url: "/v1/test/limited" });
    expect(res.statusCode).toBe(429);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(res.headers["retry-after"]).toBeDefined();
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["rate-limited"].type, status: 429 });
  });

  it("keys on the address the trusted proxy appended, not on one a client wrote", async () => {
    const { app } = await build({ routes: limited });
    const from = (forwarded: string) =>
      app.inject({
        method: "GET",
        url: "/v1/test/limited",
        remoteAddress: "172.18.0.5", // Nginx
        headers: { "x-forwarded-for": forwarded },
      });
    expect((await from("1.2.3.4, 5.6.7.8")).statusCode).toBe(200);
    // Same real client (5.6.7.8), different forged first entry: still limited.
    expect((await from("9.9.9.9, 5.6.7.8")).statusCode).toBe(429);
    // A different real client has its own limit.
    expect((await from("1.2.3.4, 5.6.7.9")).statusCode).toBe(200);
  });

  it("ignores X-Forwarded-For from a peer outside the private network", async () => {
    const { app } = await build({ routes: limited });
    const direct = (forwarded: string) =>
      app.inject({
        method: "GET",
        url: "/v1/test/limited",
        remoteAddress: "203.0.113.9",
        headers: { "x-forwarded-for": forwarded },
      });
    expect((await direct("5.6.7.8")).statusCode).toBe(200);
    // Keyed on 203.0.113.9 itself, so a new forged address does not reset the limit.
    expect((await direct("5.6.7.10")).statusCode).toBe(429);
  });
});

describe("OpenAPI", () => {
  it("serves /v1/openapi.json in development", async () => {
    const { app } = await build({ config: { nodeEnv: "development", auth: TEST_AUTH } });
    const res = await app.inject({ method: "GET", url: "/v1/openapi.json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json<{ openapi: string; paths: Record<string, unknown> }>();
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/v1/health", "/v1/ready"]));
  });

  it("does not serve /v1/openapi.json outside development", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/v1/openapi.json" });
    expect(res.statusCode).toBe(404);
  });
});
