// Synthetic test data: not real people or tenants (CLAUDE.md §5.2).
/**
 * Sign-in, sessions and the authenticate step through the server, with an
 * in-memory database and OIDC client (F-04, Technical Plan §1–§5). The same
 * paths against Keycloak and PostgreSQL are in test/auth/.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { MeResponseSchema } from "@humanagi/shared/access-schema";
import type { FastifyInstance } from "fastify";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LIVE_CLOSE } from "@humanagi/shared/live";
import { NO_AUDIT_ROUTES } from "../audit/no-audit-routes.js";
import type { LiveSocket } from "../live/hub.js";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { buildServer } from "../server.js";
import { claims, FakeDb, FakeOidc, TEST_AUTH, TEST_ORIGIN } from "../testing/fakes.js";
import { IdpUnavailable } from "./oidc.js";
import { hashSessionId } from "./session.js";
import { startSweeper } from "./sweeper.js";

const T0 = new Date("2026-12-14T10:00:00Z");
const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };
const SITE_A = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const SITE_B = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";

let app: FastifyInstance;
let db: FakeDb;
let oidc: FakeOidc;
let clock: Date;
let lines: Record<string, unknown>[];

function testRoutes(a: FastifyInstance) {
  a.get("/v1/test/tenant", { config: { auth: { authority: "tenant" }, audit: "none" } }, (req) =>
    req.tenantTx((_q, grants) => Promise.resolve({ grants })),
  );
  a.post("/v1/test/tenant", { config: { auth: { authority: "tenant" }, audit: "none" } }, () => ({
    ok: true,
  }));
  a.get(
    "/v1/test/admin",
    {
      config: {
        auth: {
          authority: "tenant",
          capability: { name: "users.manage", level: "tenant" },
          mfa: true,
        },
        audit: "none",
      },
    },
    (req) => req.tenantTx(() => Promise.resolve({ ok: true })),
  );
  a.get(
    "/v1/test/sites/:siteId",
    {
      config: {
        auth: {
          authority: "tenant",
          capability: { name: "sites.manage", level: "site", siteParam: "siteId" },
        },
        audit: "none",
      },
    },
    (req) => req.tenantTx(() => Promise.resolve({ ok: true })),
  );
  a.get(
    "/v1/test/unchecked",
    {
      config: {
        auth: {
          authority: "tenant",
          capability: { name: "sites.manage", level: "site", siteParam: "x" },
        },
        audit: "none",
      },
    },
    () => ({ leaked: true }),
  );
  a.get(
    "/v1/test/platform",
    { config: { auth: { authority: "platform", mfa: true }, audit: "none" } },
    () => ({
      ok: true,
    }),
  );
}

beforeEach(async () => {
  db = new FakeDb();
  oidc = new FakeOidc();
  clock = T0;
  lines = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      cb();
    },
  });
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    oidc,
    logger: createLogger("api", stream),
    now: () => clock,
    noAuditRoutes: [
      ...NO_AUDIT_ROUTES,
      { method: "POST", url: "/v1/test/tenant", reason: "test route that writes nothing" },
    ],
    routes: testRoutes,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }, name: string) =>
  res.cookies.find((c) => c.name === name);

async function startLogin(query = "") {
  const res = await app.inject({ method: "GET", url: `/v1/auth/login${query}` });
  const login = cookieOf(res, "__Secure-hf_login");
  const location = new URL(res.headers.location ?? "");
  return {
    res,
    login: login?.value ?? "",
    state: location.searchParams.get("state") ?? "",
    location,
  };
}

async function callback(login: string, form: Record<string, string>, sessionCookie?: string) {
  const cookies = [`__Secure-hf_login=${login}`];
  if (sessionCookie !== undefined) cookies.push(`__Host-hf_session=${sessionCookie}`);
  return app.inject({
    method: "POST",
    url: "/v1/auth/callback",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookies.join("; ") },
    payload: new URLSearchParams(form).toString(),
  });
}

/** One tenant with one member; returns what the tests need. */
function tenantWith(
  grants: { role: "tenant_admin" | "viewer" | "site_manager"; siteId: string | null }[],
) {
  const { tenantId, orgId } = db.addTenant("Plant");
  const org = { alias: "plant", id: orgId };
  return {
    tenantId,
    org,
    async enrol(sub = "subject-1") {
      const { personId } = await db.upsertPerson(sub, "Tara Admin", "tara@example.test");
      db.member(tenantId, personId, "active", grants);
      return personId;
    },
  };
}

/** Signs in through the routes; returns the session cookie. */
async function signIn(query: string, ...legs: ReturnType<typeof claims>[]): Promise<string> {
  let { login, state } = await startLogin(query);
  for (const leg of legs) {
    oidc.next.push(leg);
    const res = await callback(login, { state, code: "c" });
    const session = cookieOf(res, "__Host-hf_session");
    if (session !== undefined) return session.value;
    const next = cookieOf(res, "__Secure-hf_login");
    if (next === undefined) throw new Error(`no session: ${res.headers.location}`);
    login = next.value;
    state = new URL(res.headers.location ?? "").searchParams.get("state") ?? "";
  }
  throw new Error("sign-in did not end in a session");
}

const asTenant = (cookie: string, tenantId: string, extra: Record<string, string> = {}) => ({
  cookie: `__Host-hf_session=${cookie}`,
  "x-hf-context": `tenant:${tenantId}`,
  ...extra,
});

describe("GET /v1/auth/login", () => {
  it("sets the sealed login cookie and redirects to Keycloak with prompt=login", async () => {
    const { res, location } = await startLogin("?return_to=/fleet");
    expect(res.statusCode).toBe(303);
    expect(location.searchParams.get("prompt")).toBe("login");
    expect(location.searchParams.has("acr_values")).toBe(false);
    expect(location.searchParams.get("scope")).toBe("openid organization");
    const login = cookieOf(res, "__Secure-hf_login") as Record<string, unknown>;
    expect(login).toMatchObject({
      path: "/v1/auth/",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      maxAge: 600,
    });
  });

  it("asks for the second factor for the platform and for step_up=1", async () => {
    for (const q of ["?intent=platform", "?intent=tenant&org=plant&step_up=1"]) {
      const { location } = await startLogin(q);
      expect(location.searchParams.get("acr_values")).toBe("mfa");
      expect(location.searchParams.get("prompt")).toBe("login");
    }
    expect((await startLogin("?intent=platform")).location.searchParams.get("scope")).toBe(
      "openid",
    );
    expect((await startLogin("?intent=tenant&org=plant")).location.searchParams.get("scope")).toBe(
      "openid organization:plant",
    );
  });

  it("refuses intent=tenant without org, and a malformed alias", async () => {
    for (const q of ["?intent=tenant", "?intent=tenant&org=Bad_Alias", "?intent=root"]) {
      const res = await app.inject({ method: "GET", url: `/v1/auth/login${q}` });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ type: PROBLEM_TYPES.validation.type });
    }
  });

  it("answers 503 with Retry-After when Keycloak is unreachable", async () => {
    oidc.down = true;
    const res = await app.inject({ method: "GET", url: "/v1/auth/login" });
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("2");
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["service-unavailable"].type });
  });

  it("never logs the login hint or the state", async () => {
    await startLogin("?login_hint=tara%40example.test");
    const text = JSON.stringify(lines);
    expect(text).not.toContain("tara@example.test");
    expect(lines.some((l) => l["event"] === "auth.login_started")).toBe(true);
  });
});

describe("POST /v1/auth/callback", () => {
  const noAccess = (
    res: { statusCode: number; headers: Record<string, unknown> },
    reason: string,
  ) => {
    expect(res.statusCode).toBe(303);
    expect(res.headers["location"]).toBe(`/no-access?reason=${reason}`);
  };

  it("refuses a missing or mismatched login cookie, Keycloak's error and an unexchangeable code", async () => {
    const { login, state } = await startLogin();
    noAccess(await callback("", { state, code: "c" }), "login_expired");
    noAccess(await callback(login, { state: "other", code: "c" }), "login_expired");
    noAccess(await callback(login, { state, error: "access_denied" }), "login_error");
    noAccess(await callback(login, { state, code: "refused" }), "idp_unavailable");
    oidc.next.push(new IdpUnavailable("keys"));
    noAccess(await callback(login, { state, code: "c" }), "idp_unavailable");
  });

  it("answers a post without a body as an expired sign-in", async () => {
    noAccess(await app.inject({ method: "POST", url: "/v1/auth/callback" }), "login_expired");
  });

  it("refuses an expired login cookie (600 s)", async () => {
    const { login, state } = await startLogin();
    clock = new Date(T0.getTime() + 601_000);
    noAccess(await callback(login, { state, code: "c" }), "login_expired");
  });

  it("clears the login cookie on every callback", async () => {
    const { login, state } = await startLogin();
    const res = await callback(login, { state, error: "x" });
    expect(cookieOf(res, "__Secure-hf_login")).toMatchObject({ value: "", path: "/v1/auth/" });
  });

  it("refuses a token whose auth_time is older than the sign-in (stale_authentication)", async () => {
    const { login, state } = await startLogin();
    oidc.next.push(claims({ authTime: T0.getTime() / 1000 - 60 }));
    noAccess(await callback(login, { state, code: "c" }), "stale_authentication");
  });

  it("passes the login cookie's nonce to verification", async () => {
    const { login, state } = await startLogin();
    oidc.next.push(claims({ authTime: T0.getTime() / 1000 }));
    await callback(login, { state, code: "c" });
    expect(oidc.lastNonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("creates a tenant session for a member and returns to return_to with signed_in=1", async () => {
    const t = tenantWith([{ role: "viewer", siteId: null }]);
    await t.enrol();
    const { login, state } = await startLogin("?return_to=/fleet");
    oidc.next.push(claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
    const res = await callback(login, { state, code: "c" });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe("/fleet?signed_in=1");
    expect(cookieOf(res, "__Host-hf_session")).toMatchObject({
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
    });
    expect(cookieOf(res, "__Host-hf_session")).not.toHaveProperty("maxAge");
    const [row] = [...db.sessions.values()];
    expect(row).toMatchObject({
      authority: "tenant",
      tenantId: t.tenantId,
      orgAlias: "plant",
      stepUpAt: null,
    });
    expect(row?.expiresAt.getTime()).toBe(T0.getTime() + TEST_AUTH.sessionMaxS * 1000);
    const logged = lines.find((l) => l["event"] === "auth.callback");
    expect(logged).toMatchObject({ outcome: "session", authority: "tenant" });
    expect(JSON.stringify(lines)).not.toContain("kc-sid-1");
  });

  it("steps a tenant admin up: Keycloak again with acr_values=mfa, no prompt, the same person", async () => {
    const t = tenantWith([{ role: "tenant_admin", siteId: null }]);
    await t.enrol();
    const { login, state } = await startLogin("?intent=tenant&org=plant");
    oidc.next.push(claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
    const first = await callback(login, { state, code: "c" });
    expect(cookieOf(first, "__Host-hf_session")).toBeUndefined();
    const to = new URL(first.headers.location ?? "");
    expect(to.searchParams.get("acr_values")).toBe("mfa");
    expect(to.searchParams.has("prompt")).toBe(false);
    expect(to.searchParams.get("login_hint")).toBe("tara@example.test");
    expect(to.searchParams.get("scope")).toBe("openid organization:plant");
    expect(to.searchParams.get("state")).not.toBe(state);

    const next = cookieOf(first, "__Secure-hf_login")?.value ?? "";
    clock = new Date(T0.getTime() + 20_000);
    oidc.next.push(
      claims({ authTime: T0.getTime() / 1000 + 15, orgs: [t.org], acr: "mfa", amr: ["otp"] }),
    );
    const second = await callback(next, { state: to.searchParams.get("state") ?? "", code: "c2" });
    expect(cookieOf(second, "__Host-hf_session")).toBeDefined();
    expect([...db.sessions.values()][0]?.stepUpAt).toEqual(clock);
  });

  it("refuses a step-up below level 2, or naming another person", async () => {
    const t = tenantWith([{ role: "tenant_admin", siteId: null }]);
    await t.enrol();
    for (const [second, reason] of [
      [claims({ authTime: T0.getTime() / 1000, orgs: [t.org], acr: "1" }), "step_up_failed"],
      [
        claims({ authTime: T0.getTime() / 1000, orgs: [t.org], acr: "mfa", sub: "subject-2" }),
        "step_up_mismatch",
      ],
    ] as const) {
      const { login, state } = await startLogin();
      oidc.next.push(claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
      const first = await callback(login, { state, code: "c" });
      const to = new URL(first.headers.location ?? "");
      oidc.next.push(second);
      noAccess(
        await callback(cookieOf(first, "__Secure-hf_login")?.value ?? "", {
          state: to.searchParams.get("state") ?? "",
          code: "c",
        }),
        reason,
      );
    }
    expect(db.sessions.size).toBe(0);
  });

  it("does not count a level-2 token the sign-in did not ask for", async () => {
    const t = tenantWith([{ role: "tenant_admin", siteId: null }]);
    await t.enrol();
    const { login, state } = await startLogin();
    oidc.next.push(claims({ authTime: T0.getTime() / 1000, orgs: [t.org], acr: "mfa" }));
    const res = await callback(login, { state, code: "c" });
    expect(new URL(res.headers.location ?? "").searchParams.get("acr_values")).toBe("mfa");
  });

  it("creates a platform session for a super admin at level 2, and refuses anyone else", async () => {
    const { personId } = await db.upsertPerson("subject-1", "Sue", null);
    db.platformGrants.add(personId);
    const session = await signIn(
      "?intent=platform",
      claims({ authTime: T0.getTime() / 1000, acr: "mfa" }),
    );
    expect(db.sessions.size).toBe(1);
    expect([...db.sessions.values()][0]).toMatchObject({
      authority: "platform",
      tenantId: null,
      stepUpAt: T0,
    });
    expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const { login, state } = await startLogin("?intent=platform");
    oidc.next.push(claims({ sub: "subject-9", authTime: T0.getTime() / 1000, acr: "mfa" }));
    noAccess(await callback(login, { state, code: "c" }), "no_platform_access");
  });

  it("refuses a code past its expiry and clears one still valid", async () => {
    const t = tenantWith([{ role: "viewer", siteId: null }]);
    const personId = await t.enrol();
    const person = db.persons.get("subject-1")!;
    person.codeExpiresAt = new Date(T0.getTime() - 1000);
    const { login, state } = await startLogin();
    oidc.next.push(claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
    noAccess(await callback(login, { state, code: "c" }), "code_expired");
    expect(person.codeExpiresAt).not.toBeNull();

    person.codeExpiresAt = new Date(T0.getTime() + 1000);
    const again = await startLogin("?intent=platform");
    oidc.next.push(claims({ authTime: T0.getTime() / 1000, acr: "mfa" }));
    noAccess(await callback(again.login, { state: again.state, code: "c" }), "no_platform_access");
    expect(person.codeExpiresAt).toBeNull();
    expect(personId).toBe(person.id);
  });

  it("leaves the current session untouched on a refusal, and replaces it on a new session", async () => {
    const t = tenantWith([{ role: "viewer", siteId: null }]);
    await t.enrol();
    const first = await signIn("", claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
    const { login, state } = await startLogin();
    noAccess(await callback(login, { state, error: "x" }, first), "login_error");
    expect(db.sessions.size).toBe(1);

    // F-09: the replaced session's live sockets close at once.
    const closed: number[] = [];
    const socket = {
      ws: {
        OPEN: 1,
        readyState: 1,
        bufferedAmount: 0,
        send: () => undefined,
        close: (code: number) => closed.push(code),
      },
      idHash: hashSessionId(first),
      tenantId: t.tenantId,
      personId: "p",
      sites: new Set<string>(),
    } as unknown as LiveSocket;
    app.live.add(socket);

    const again = await startLogin();
    oidc.next.push(claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
    const res = await callback(again.login, { state: again.state, code: "c" }, first);
    expect(cookieOf(res, "__Host-hf_session")?.value).not.toBe(first);
    expect(db.sessions.size).toBe(1);
    expect(closed).toEqual([LIVE_CLOSE.unauthenticated]);
    app.live.remove(socket);
  });

  it("accepts only a form body up to 16 KB", async () => {
    const { login, state } = await startLogin();
    const res = await callback(login, { state, code: "c".repeat(17 * 1024) });
    expect(res.statusCode).toBe(413);
    const json = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      headers: { ...SAME_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      payload: "a=b",
    });
    expect(json.statusCode).toBe(404);
  });
});

describe("the authenticate step (§4)", () => {
  let tenantId: string;
  let cookie: string;

  beforeEach(async () => {
    const t = tenantWith([{ role: "site_manager", siteId: SITE_A }]);
    tenantId = t.tenantId;
    await t.enrol();
    cookie = await signIn("", claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
  });

  const get = (url: string, headers: Record<string, string>) =>
    app.inject({ method: "GET", url, headers });

  it("refuses a request without a session, or with an unknown one, and clears the cookie", async () => {
    const none = await app.inject({ method: "GET", url: "/v1/test/tenant" });
    expect(none.statusCode).toBe(401);
    expect(none.json()).toMatchObject({ type: PROBLEM_TYPES.unauthenticated.type });
    const unknown = await get("/v1/test/tenant", asTenant("not-a-session", tenantId));
    expect(unknown.statusCode).toBe(401);
    expect(cookieOf(unknown, "__Host-hf_session")).toMatchObject({ value: "", path: "/" });
  });

  it("serves the session's tenant with its grants", async () => {
    const res = await get("/v1/test/tenant", asTenant(cookie, tenantId));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ grants: [{ role: "site_manager", siteId: SITE_A }] });
  });

  it("ends a session idle too long, or past its maximum (injected clock)", async () => {
    clock = new Date(T0.getTime() + (TEST_AUTH.sessionIdleS + 1) * 1000);
    expect((await get("/v1/test/tenant", asTenant(cookie, tenantId))).statusCode).toBe(401);
    expect(db.sessions.size).toBe(0);

    clock = T0;
    const t2 = tenantWith([{ role: "viewer", siteId: null }]);
    await t2.enrol("subject-2");
    const c2 = await signIn(
      "",
      claims({ sub: "subject-2", authTime: T0.getTime() / 1000, orgs: [t2.org] }),
    );
    // Active every 20 minutes, it still ends at the maximum.
    for (let m = 20; m * 60 < TEST_AUTH.sessionMaxS; m += 20) {
      clock = new Date(T0.getTime() + m * 60_000);
      expect((await get("/v1/test/tenant", asTenant(c2, t2.tenantId))).statusCode).toBe(200);
    }
    clock = new Date(T0.getTime() + TEST_AUTH.sessionMaxS * 1000);
    expect((await get("/v1/test/tenant", asTenant(c2, t2.tenantId))).statusCode).toBe(401);
  });

  it("touches last_active_at at most once a minute, never for background requests", async () => {
    const before = db.touches;
    clock = new Date(T0.getTime() + 30_000);
    await get("/v1/test/tenant", asTenant(cookie, tenantId));
    expect(db.touches).toBe(before);
    clock = new Date(T0.getTime() + 61_000);
    await get("/v1/test/tenant", asTenant(cookie, tenantId, { "x-hf-background": "1" }));
    expect(db.touches).toBe(before);
    await get("/v1/test/tenant", asTenant(cookie, tenantId));
    expect(db.touches).toBe(before + 1);
  });

  it("ends the session when the tenant is no longer active", async () => {
    db.tenants.get(tenantId)!.status = "suspended";
    expect((await get("/v1/test/tenant", asTenant(cookie, tenantId))).statusCode).toBe(401);
    expect(db.sessions.size).toBe(0);
  });

  it("refuses the wrong authority both ways", async () => {
    const res = await get("/v1/test/platform", {
      cookie: `__Host-hf_session=${cookie}`,
      "x-hf-context": "platform",
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["wrong-authority"].type });

    const { personId } = await db.upsertPerson("subject-3", "Sue", null);
    db.platformGrants.add(personId);
    const p = await signIn(
      "?intent=platform",
      claims({ sub: "subject-3", authTime: T0.getTime() / 1000, acr: "mfa" }),
    );
    const back = await get("/v1/test/tenant", {
      cookie: `__Host-hf_session=${p}`,
      "x-hf-context": "platform",
    });
    expect(back.statusCode).toBe(403);
    expect(
      (
        await get("/v1/test/platform", {
          cookie: `__Host-hf_session=${p}`,
          "x-hf-context": "platform",
        })
      ).statusCode,
    ).toBe(200);

    // The grant is gone: the next request ends the session.
    db.platformGrants.delete(personId);
    expect((await get("/v1/test/platform", { cookie: `__Host-hf_session=${p}` })).statusCode).toBe(
      401,
    );
  });

  it("answers session-changed for another tab's context, and for a write without the header", async () => {
    const other = await get(
      "/v1/test/tenant",
      asTenant(cookie, "00000000-0000-4000-8000-000000000000"),
    );
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ type: PROBLEM_TYPES["session-changed"].type });
    expect(
      (await get("/v1/test/tenant", { cookie: `__Host-hf_session=${cookie}` })).statusCode,
    ).toBe(200);
    const write = await app.inject({
      method: "POST",
      url: "/v1/test/tenant",
      headers: { ...SAME_ORIGIN, cookie: `__Host-hf_session=${cookie}` },
    });
    expect(write.statusCode).toBe(409);
    const ok = await app.inject({
      method: "POST",
      url: "/v1/test/tenant",
      headers: { ...SAME_ORIGIN, ...asTenant(cookie, tenantId) },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("refuses a cross-site write before anything else", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/test/tenant",
      headers: { "sec-fetch-site": "cross-site", ...asTenant(cookie, tenantId) },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["cross-site"].type });
  });

  it("checks the capability at the site named by the route", async () => {
    expect((await get(`/v1/test/sites/${SITE_A}`, asTenant(cookie, tenantId))).statusCode).toBe(
      200,
    );
    const b = await get(`/v1/test/sites/${SITE_B}`, asTenant(cookie, tenantId));
    expect(b.statusCode).toBe(403);
    expect(b.json()).toMatchObject({ type: PROBLEM_TYPES.forbidden.type });
  });

  it("refuses a suspended membership on the next request", async () => {
    const personId = db.persons.get("subject-1")!.id;
    db.memberships.set(`${tenantId}/${personId}`, "suspended");
    expect((await get(`/v1/test/sites/${SITE_A}`, asTenant(cookie, tenantId))).statusCode).toBe(
      403,
    );
    expect((await get("/v1/test/tenant", asTenant(cookie, tenantId))).json()).toEqual({
      grants: [],
    });
  });

  it("answers 500, never the data, when a capability route skips tenantTx", async () => {
    const res = await get("/v1/test/unchecked", asTenant(cookie, tenantId));
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("leaked");
  });
});

describe("the second factor on admin routes (§3)", () => {
  it("answers step-up-required without it, and after the window", async () => {
    const t = tenantWith([{ role: "tenant_admin", siteId: null }]);
    await t.enrol();
    const { login, state } = await startLogin("?step_up=1");
    oidc.next.push(claims({ authTime: T0.getTime() / 1000, orgs: [t.org], acr: "mfa" }));
    const cookie =
      cookieOf(await callback(login, { state, code: "c" }), "__Host-hf_session")?.value ?? "";
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/test/admin",
          headers: asTenant(cookie, t.tenantId),
        })
      ).statusCode,
    ).toBe(200);

    // A session without the second factor (as a grant that became admin mid-session would have).
    [...db.sessions.values()][0]!.stepUpAt = null;
    const without = await app.inject({
      method: "GET",
      url: "/v1/test/admin",
      headers: asTenant(cookie, t.tenantId),
    });
    expect(without.statusCode).toBe(403);
    expect(without.json()).toMatchObject({ type: PROBLEM_TYPES["step-up-required"].type });

    [...db.sessions.values()][0]!.stepUpAt = new Date(
      T0.getTime() - (TEST_AUTH.mfaMaxAgeS + 1) * 1000,
    );
    [...db.sessions.values()][0]!.lastActiveAt = T0;
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/test/admin",
          headers: asTenant(cookie, t.tenantId),
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe("POST /v1/auth/logout and GET /v1/me", () => {
  it("answers /v1/me for a tenant session, matching the strict schema", async () => {
    const t = tenantWith([{ role: "viewer", siteId: null }]);
    await t.enrol();
    const cookie = await signIn("", claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
    const res = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: asTenant(cookie, t.tenantId),
    });
    expect(res.statusCode).toBe(200);
    const me = res.json<Record<string, unknown>>();
    expect(Value.Check(MeResponseSchema, me)).toBe(true);
    expect(me).toMatchObject({
      person: { name: "Tara Admin", email: "tara@example.test" },
      platform: { roles: [] },
      tenant: {
        id: t.tenantId,
        name: "Plant",
        alias: "plant",
        grants: [{ role: "viewer", siteId: null }],
      },
    });
  });

  it("answers /v1/me for a platform session without a tenant", async () => {
    const { personId } = await db.upsertPerson("subject-1", "Sue", null);
    db.platformGrants.add(personId);
    const cookie = await signIn(
      "?intent=platform",
      claims({ authTime: T0.getTime() / 1000, acr: "mfa", email: null }),
    );
    const res = await app.inject({
      method: "GET",
      url: "/v1/me",
      headers: { cookie: `__Host-hf_session=${cookie}` },
    });
    expect(res.json()).toMatchObject({
      person: { email: null },
      platform: { roles: ["super_admin"] },
      tenant: null,
    });
    expect(Value.Check(MeResponseSchema, res.json())).toBe(true);
  });

  it("saves settings with a strict body and answers them in /v1/me", async () => {
    const t = tenantWith([{ role: "viewer", siteId: null }]);
    await t.enrol();
    const cookie = await signIn("", claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
    const headers = { ...SAME_ORIGIN, ...asTenant(cookie, t.tenantId) };
    const meNow = async () =>
      (await app.inject({ method: "GET", url: "/v1/me", headers })).json<{ settings: unknown }>();
    expect((await meNow()).settings).toBeNull();

    const put = (payload: unknown) =>
      app.inject({ method: "PUT", url: "/v1/me/settings", headers, payload: payload as object });
    for (const bad of [
      { theme: "light" },
      { theme: "blue", navCollapsed: true },
      { theme: "light", navCollapsed: true, colour: "red" },
    ]) {
      const res = await put(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json()).toMatchObject({ type: PROBLEM_TYPES.validation.type });
    }
    expect((await put({ theme: "light", navCollapsed: true })).statusCode).toBe(204);
    expect((await meNow()).settings).toEqual({ theme: "light", navCollapsed: true });
    const res = await meNow();
    expect(Value.Check(MeResponseSchema, res)).toBe(true);

    const none = await app.inject({
      method: "PUT",
      url: "/v1/me/settings",
      headers: SAME_ORIGIN,
      payload: { theme: "dark", navCollapsed: false },
    });
    expect(none.statusCode).toBe(401);
  });

  it("ends the session and answers Keycloak's logout URL, with or without a session", async () => {
    const t = tenantWith([{ role: "viewer", siteId: null }]);
    await t.enrol();
    const cookie = await signIn("", claims({ authTime: T0.getTime() / 1000, orgs: [t.org] }));
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { ...SAME_ORIGIN, cookie: `__Host-hf_session=${cookie}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ logoutUrl: oidc.logoutUrl() });
    expect(db.sessions.size).toBe(0);
    expect(cookieOf(res, "__Host-hf_session")).toMatchObject({ value: "" });
    const again = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: SAME_ORIGIN,
    });
    expect(again.statusCode).toBe(200);
    const cross = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { origin: "https://evil.example" },
    });
    expect(cross.statusCode).toBe(403);
  });
});

describe("the route registry's auth checks (§3)", () => {
  const build = (routes: (a: FastifyInstance) => void) =>
    buildServer({
      config: { nodeEnv: "production", auth: TEST_AUTH },
      db: new FakeDb(),
      oidc: new FakeOidc(),
      logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
      routes,
    });

  it.each<[string, object, string]>([
    ["no declaration", { audit: "none" }, "must declare config.auth"],
    [
      "a platform route without mfa",
      { audit: "none", auth: { authority: "platform" } },
      "must set mfa: true",
    ],
    [
      "an admin-only capability without mfa",
      {
        audit: "none",
        auth: { authority: "tenant", capability: { name: "users.manage", level: "tenant" } },
      },
      "must set mfa: true",
    ],
    [
      "an unknown capability",
      {
        audit: "none",
        auth: { authority: "tenant", capability: { name: "robots.fly", level: "tenant" } },
      },
      "unknown capability",
    ],
    [
      "a site capability without siteParam",
      {
        audit: "none",
        auth: { authority: "tenant", capability: { name: "sites.manage", level: "site" } },
      },
      "without siteParam",
    ],
    ["an unknown authority", { audit: "none", auth: { authority: "robot" } }, "unknown authority"],
  ])("refuses %s", async (_name, config, message) => {
    await expect(build((a) => a.get("/v1/test/x", { config }, () => ({})))).rejects.toThrow(
      message,
    );
  });

  it("starts with a site-level capability that a site manager also holds, without mfa", async () => {
    const server = await build((a) =>
      a.get(
        "/v1/test/x/:s",
        {
          config: {
            audit: "none",
            auth: {
              authority: "tenant",
              capability: { name: "users.manage", level: "site", siteParam: "s" },
            },
          },
        },
        () => ({}),
      ),
    );
    await server.close();
  });
});

describe("the session sweeper", () => {
  it("deletes ended sessions and logs the count", async () => {
    const calls: [Date, number][] = [];
    const logged: object[] = [];
    const sweeper = startSweeper({
      db: { sessionSweep: (now, idle) => (calls.push([now, idle]), Promise.resolve(3)) },
      logger: { info: (o: object) => logged.push(o), warn: () => undefined },
      idleS: 1800,
      now: () => T0,
    });
    expect(await sweeper.runOnce()).toBe(3);
    await sweeper.stop();
    expect(calls).toEqual([[T0, 1800]]);
    expect(logged).toEqual([{ event: "auth.sessions_swept", deleted: 3 }]);
  });
});

it("the test origin is the configured public origin", () => {
  expect(TEST_AUTH.publicOrigin).toBe(TEST_ORIGIN);
});
