// Synthetic test data: not real people, tenants or sites (CLAUDE.md §5.2).
/**
 * The invitation routes over the in-memory database and a scripted broker
 * (F-31, plan items 19 and 22): the order of §4, the refusals, the answer's
 * code handling, the email lock and the rate limit. The same routes against
 * PostgreSQL and Keycloak are in test/users/invitations.int.test.ts.
 */
import { Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { createLogger } from "@humanagi/shared";
import type { Grant } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { buildServer } from "../server.js";
import { invitationLog } from "./invitations.js";
import { FakeBroker, FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";

const SITE_A = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const NOW = new Date("2026-12-17T10:00:00Z");
const MEMBERSHIP = "8c2f0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e08";

let app: FastifyInstance;
let db: FakeDb;
let broker: FakeBroker;
let tenantId: string;
let sql: string[];
/** The email's current member row in the tenant, or none. */
let existing: Record<string, unknown> | undefined;
let domains: string[];
let pending: number;

beforeEach(async () => {
  db = new FakeDb();
  db.audits = [];
  broker = new FakeBroker();
  sql = [];
  existing = undefined;
  domains = ["example.test"];
  pending = 0;
  db.onQuery = (text) => {
    if (text.includes("app.current_grants()")) return undefined;
    sql.push(text);
    if (text.includes("FOR UPDATE")) return existing === undefined ? [] : [{ id: MEMBERSHIP }];
    if (text.startsWith("SELECT person_id FROM app.memberships"))
      return existing === undefined ? [] : [{ person_id: existing["person_id"] }];
    if (text.includes("WHERE out_person_id"))
      return existing === undefined ? [] : [{ out_email: existing["email"] }];
    if (text.includes("AS membership_id")) return existing === undefined ? [] : [existing];
    if (text.includes("app.tenant_org_id()")) return [{ org: "org-1" }];
    if (text.includes("count(*)::int")) return [{ n: pending }];
    if (text.includes("app.tenant_email_domains()")) return [{ d: domains }];
    if (text.startsWith("INSERT INTO app.memberships")) return [{ id: MEMBERSHIP }];
    if (text.startsWith("INSERT INTO app.role_grants")) return [{ id: randomUUID() }];
    return [];
  };
  tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
    users: { broker, ratePerPersonHour: 3, maxOutstanding: 5 },
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const session = (grants: Grant[], stepUp = false) =>
  fakeTenantSession(db, { tenantId, grants, stepUpAt: stepUp ? NOW : null, now: NOW });
const admin = () => session([{ role: "tenant_admin", siteId: null }], true);
const managerOfA = () => session([{ role: "site_manager", siteId: SITE_A }]);
const body = (over: object = {}) => ({
  invitationId: randomUUID(),
  email: "Ana@Example.test",
  firstName: "Ana",
  lastName: "Invitee",
  grants: [{ role: "operator", siteId: SITE_A }],
  ...over,
});
const invite = (headers: Record<string, string>, payload: object) =>
  app.inject({ method: "POST", url: "/v1/invitations", headers, payload });
const siteInvite = (headers: Record<string, string>, payload: object) =>
  app.inject({ method: "POST", url: `/v1/sites/${SITE_A}/invitations`, headers, payload });

describe("POST /v1/invitations", () => {
  it("invites a new person: requested, broker, then the membership with succeeded", async () => {
    const res = await invite(admin().headers, body());
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const answer = res.json<{ code: string; link: string; invitedUntil: string }>();
    expect(answer).toMatchObject({ membershipId: MEMBERSHIP, code: "FAKECODEABCDEFGHJKLM" });
    expect(answer.invitedUntil).toBe("2026-12-24T10:00:00.000Z");
    expect(answer.link).toContain("intent=tenant");
    expect(answer.link).not.toContain("step_up");
    expect(broker.calls[0]).toMatchObject({
      verb: "ensureInvitee",
      args: { email: "ana@example.test", allowNew: true, allowExisting: true, admin: false },
    });
    expect(db.audits?.map((a) => [a.action, a.stage ?? "done"])).toEqual([
      ["users.invitation.created", "requested"],
      ["users.role_grant.granted", "done"],
      ["users.invitation.created", "succeeded"],
    ]);
  });

  it("asks a tenant_admin invitee for the second factor in the link", async () => {
    const res = await invite(
      admin().headers,
      body({ grants: [{ role: "tenant_admin", siteId: null }] }),
    );
    expect(res.json<{ link: string }>().link).toContain("step_up=1");
    expect(broker.calls[0]?.args).toMatchObject({ admin: true });
  });

  it("refuses an active member, a suspended one, and a super admin, before any requested row", async () => {
    existing = { membership_id: MEMBERSHIP, person_id: randomUUID(), status: "active", grants: [] };
    expect((await invite(admin().headers, body())).json()).toMatchObject({
      type: PROBLEM_TYPES["already-member"].type,
    });
    existing = { ...existing, status: "suspended" };
    expect((await invite(admin().headers, body())).json()).toMatchObject({
      type: PROBLEM_TYPES["member-suspended"].type,
    });
    existing = undefined;
    db.platformEmails.add("ana@example.test");
    expect((await invite(admin().headers, body())).statusCode).toBe(403);
    expect(db.audits).toEqual([]);
    expect(broker.calls).toEqual([]);
  });

  it("outside the domains, continues with allowNew off and maps the broker's answers", async () => {
    domains = ["other.test"];
    broker.answers.ensureInvitee = () => ({ kind: "not-found" });
    const res = await invite(admin().headers, body());
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["email-domain-not-allowed"].type });
    expect(broker.calls[0]?.args).toMatchObject({ allowNew: false });
    expect(db.audits?.map((a) => a.stage)).toEqual(["requested", "failed"]);

    broker.answers.ensureInvitee = () => ({ kind: "pending-elsewhere" });
    expect((await invite(admin().headers, body())).json()).toMatchObject({
      type: PROBLEM_TYPES["pending-elsewhere"].type,
    });
  });

  it("adds an existing account without a code", async () => {
    broker.answers.ensureInvitee = () => ({
      kind: "existing",
      subject: "subject-x",
      name: "Ext Person",
      email: "ext@partner.test",
    });
    const res = await invite(admin().headers, body({ email: "ext@partner.test" }));
    expect(res.statusCode).toBe(201);
    expect(res.json()).not.toHaveProperty("code");
  });

  it("answers invitation-in-progress while another request holds the email lock", async () => {
    db.heldLocks.add(`humanagi.invite:${tenantId}:ana@example.test`);
    expect((await invite(admin().headers, body())).json()).toMatchObject({
      type: PROBLEM_TYPES["invitation-in-progress"].type,
    });
  });

  it("refuses over the outstanding cap and over the per-person rate", async () => {
    pending = 5;
    expect((await invite(admin().headers, body())).json()).toMatchObject({
      type: PROBLEM_TYPES["invitation-limit"].type,
    });
    pending = 0;
    const me = admin();
    for (let i = 0; i < 3; i += 1) expect((await invite(me.headers, body())).statusCode).toBe(201);
    const limited = await invite(me.headers, body());
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
  });

  it("answers 503 when the broker cannot be reached", async () => {
    const { BrokerUnavailable } = await import("../provision/broker-client.js");
    broker.answers.ensureInvitee = () => {
      throw new BrokerUnavailable("down");
    };
    const res = await invite(admin().headers, body());
    expect(res.statusCode).toBe(503);
    expect(db.audits?.map((a) => a.stage)).toEqual(["requested", "failed"]);
  });
});

describe("the invitation limit (F-31 decision 17)", () => {
  it("is shared by the invitation and reissue routes for one person", async () => {
    const me = admin();
    expect((await invite(me.headers, body())).statusCode).toBe(201);
    existing = {
      membership_id: MEMBERSHIP,
      person_id: randomUUID(),
      subject: "subject-ana",
      email: "ana@example.test",
      status: "invited",
      invitation_id: randomUUID(),
      account_created: true,
      grants: [{ grantId: randomUUID(), role: "viewer", siteId: SITE_A }],
    };
    const reissue = () =>
      app.inject({
        method: "POST",
        url: `/v1/invitations/${MEMBERSHIP}/reissue`,
        headers: me.headers,
        payload: { invitationId: randomUUID() },
      });
    expect((await reissue()).statusCode).toBe(200);
    existing = undefined;
    expect(
      (
        await siteInvite(me.headers, {
          ...body(),
          grants: undefined,
          roles: ["viewer"],
        })
      ).statusCode,
    ).toBe(201);
    // The fourth action in the hour, on any of the routes, is refused.
    const limited = await reissue();
    expect(limited.statusCode).toBe(429);
  });
});

describe("POST /v1/sites/:siteId/invitations", () => {
  it("invites with basic roles on the site, never existing accounts", async () => {
    const ok = await siteInvite(managerOfA().headers, {
      ...body(),
      grants: undefined,
      roles: ["viewer"],
    });
    expect(ok.statusCode).toBe(201);
    expect(broker.calls[0]?.args).toMatchObject({ allowExisting: false });

    broker.answers.ensureInvitee = () => ({
      kind: "existing",
      subject: "s",
      name: "n",
      email: "ana@example.test",
    });
    const existingAccount = await siteInvite(managerOfA().headers, {
      ...body(),
      grants: undefined,
      roles: ["viewer"],
    });
    expect(existingAccount.json()).toMatchObject({
      type: PROBLEM_TYPES["invite-needs-admin"].type,
    });
  });

  it("grants an existing member at once, without a code, and refuses outside the domains", async () => {
    existing = { membership_id: MEMBERSHIP, person_id: randomUUID(), status: "active", grants: [] };
    const res = await siteInvite(managerOfA().headers, {
      ...body(),
      grants: undefined,
      roles: ["analyst"],
    });
    expect(res.statusCode).toBe(200);
    expect(broker.calls).toEqual([]);
    existing = undefined;
    domains = ["other.test"];
    const outside = await siteInvite(managerOfA().headers, {
      ...body(),
      grants: undefined,
      roles: ["viewer"],
    });
    expect(outside.json()).toMatchObject({ type: PROBLEM_TYPES["email-domain-not-allowed"].type });
  });
});

describe("invite again and reissue", () => {
  const invited = (
    accountCreated: boolean,
    grants: object[] = [{ grantId: randomUUID(), role: "viewer", siteId: SITE_A }],
  ) => ({
    membership_id: MEMBERSHIP,
    person_id: randomUUID(),
    subject: "subject-ana",
    email: "ana@example.test",
    status: "invited",
    invitation_id: randomUUID(),
    account_created: accountCreated,
    grants,
  });

  it("gives an unused account a new code; a used one none, saying why", async () => {
    existing = invited(true);
    const res = await app.inject({
      method: "POST",
      url: `/v1/invitations/${MEMBERSHIP}/reissue`,
      headers: admin().headers,
      payload: { invitationId: randomUUID() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ code: "FAKECODE2ABCDEFGHJKL" });
    expect(db.audits?.at(-1)).toMatchObject({
      action: "users.invitation.reissued",
      stage: "succeeded",
    });

    broker.answers.reissueCode = () => ({ kind: "used" });
    const used = await app.inject({
      method: "POST",
      url: `/v1/invitations/${MEMBERSHIP}/reissue`,
      headers: admin().headers,
      payload: { invitationId: randomUUID() },
    });
    expect(used.json()).toMatchObject({ codeWithheld: "used" });
    expect(used.json()).not.toHaveProperty("code");
  });

  it("never calls the broker for an existing account invited by a tenant admin", async () => {
    existing = invited(false);
    const res = await app.inject({
      method: "POST",
      url: `/v1/invitations/${MEMBERSHIP}/reissue`,
      headers: admin().headers,
      payload: { invitationId: randomUUID() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty("code");
    expect(broker.calls).toEqual([]);
  });

  it("treats a new invitation of an invited email as invite again", async () => {
    existing = invited(true);
    const res = await invite(admin().headers, body());
    expect(res.statusCode).toBe(201);
    expect(broker.calls.map((c) => c.verb)).toEqual(["reissueCode"]);
  });

  it("lets a site manager reissue only invitations with basic grants on their sites", async () => {
    existing = invited(true);
    const ok = await app.inject({
      method: "POST",
      url: `/v1/sites/${SITE_A}/invitations/${MEMBERSHIP}/reissue`,
      headers: managerOfA().headers,
      payload: { invitationId: randomUUID() },
    });
    expect(ok.statusCode).toBe(200);
    existing = invited(true, [{ grantId: randomUUID(), role: "site_manager", siteId: SITE_A }]);
    const refused = await app.inject({
      method: "POST",
      url: `/v1/sites/${SITE_A}/invitations/${MEMBERSHIP}/reissue`,
      headers: managerOfA().headers,
      payload: { invitationId: randomUUID() },
    });
    expect(refused.statusCode).toBe(403);
  });
});

describe("invitationLog", () => {
  it("redacts a field named code at any depth, and keeps the rest", () => {
    const lines: object[] = [];
    const sink = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (o: object) => lines.push(o),
    };
    invitationLog(sink).error({
      event: "x",
      code: "CODEABCDEFGHJKLMNPQR",
      outcome: { code: "C2" },
    });
    expect(lines).toEqual([{ event: "x", code: "[redacted]", outcome: { code: "[redacted]" } }]);
  });
});
