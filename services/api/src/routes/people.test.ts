// Synthetic test data: not real people, tenants or sites (CLAUDE.md §5.2).
/**
 * People, grants, suspend and reactivate over the in-memory database (F-31,
 * plan item 11): tenant-level and site-level routes, their checks, the SQL
 * they send and their audit entries. The same routes against PostgreSQL are in
 * test/users/grants.int.test.ts.
 */
import { Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { createLogger } from "@humanagi/shared";
import type { Grant } from "@humanagi/shared/access";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../plugins/problem.js";
import { LIVE_CLOSE } from "@humanagi/shared/live";
import type { LiveSocket } from "../live/hub.js";
import { buildServer } from "../server.js";
import { BrokerUnavailable } from "../provision/broker-client.js";
import { FakeBroker, FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";

const SITE_A = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const SITE_B = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const NOW = new Date("2026-12-16T10:00:00Z");
const TARGET = "7b2f0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e09";
const MEMBERSHIP = "8c2f0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e08";

let app: FastifyInstance;
let db: FakeDb;
let broker: FakeBroker;
let tenantId: string;
let sql: string[];
/** The target person: undefined means not a member. */
let target:
  | { status: string; grants: { grantId: string; role: string; siteId: string | null }[] }
  | undefined;
/** Whether the next grant insert finds an identical grant. */
let identical: boolean;
/** Whether the target's account was created for this tenant's invitation. */
let memberAccountCreated = false;

const memberRow = () =>
  target === undefined
    ? []
    : [
        {
          membership_id: MEMBERSHIP,
          person_id: TARGET,
          subject: "subject-target",
          name: "Target Person",
          email: "target@example.test",
          status: target.status,
          invitation_id: null,
          invited_until: null,
          account_created: memberAccountCreated,
          grants: target.grants,
        },
      ];
const personRow = () =>
  target === undefined
    ? []
    : [
        {
          membership_id: MEMBERSHIP,
          person_id: TARGET,
          name: "Target Person",
          email: "target@example.test",
          status: target.status,
          invited_until: null,
          invited_by: null,
          invited_by_name: null,
          account_created: false,
          grants: target.grants,
        },
      ];

beforeEach(async () => {
  db = new FakeDb();
  db.audits = [];
  sql = [];
  target = { status: "active", grants: [] };
  identical = false;
  memberAccountCreated = false;
  db.onQuery = (text, params) => {
    if (text.includes("app.current_grants()")) return undefined;
    sql.push(text);

    if (text.startsWith("DELETE FROM app.memberships"))
      return target === undefined ? [] : [{ id: MEMBERSHIP }];
    if (text.includes("app.tenant_org_id()")) return [{ org: "org-1" }];
    if (text.includes("AS membership_id") && !text.includes("invited_by_name")) return memberRow();
    if (text.includes("invited_by_name")) {
      if (text.includes("LIMIT $4")) return personRow();
      return personRow();
    }
    if (text.startsWith("INSERT INTO app.role_grants"))
      return identical ? [] : [{ id: "11111111-2222-4333-8444-555555555555" }];
    if (text.startsWith("SELECT id FROM app.role_grants"))
      return [{ id: "99999999-2222-4333-8444-555555555555" }];
    if (text.startsWith("SELECT id, person_id, role, site_id FROM app.role_grants")) {
      const g = target?.grants.find((x) => x.grantId === params[0]);
      return g === undefined
        ? []
        : [{ id: g.grantId, person_id: TARGET, role: g.role, site_id: g.siteId }];
    }
    return [];
  };
  tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  broker = new FakeBroker();
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    users: { broker },
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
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

describe("tenant level", () => {
  it("lists people only with the second factor", async () => {
    const stale = await app.inject({
      method: "GET",
      url: "/v1/people",
      headers: session([{ role: "tenant_admin", siteId: null }]).headers,
    });
    expect(stale.json()).toMatchObject({ type: PROBLEM_TYPES["step-up-required"].type });
    const res = await app.inject({ method: "GET", url: "/v1/people", headers: admin().headers });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      items: [{ personId: TARGET, status: "active", grants: [] }],
      nextCursor: null,
    });
  });

  it("grants a role once, audited, and answers an identical grant with 200", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/people/${TARGET}/grants`,
      headers: admin().headers,
      payload: { role: "operator", siteId: SITE_A },
    });
    expect(res.statusCode).toBe(201);
    expect(db.audits).toEqual([
      {
        action: "users.role_grant.granted",
        target: { kind: "role_grant", id: "11111111-2222-4333-8444-555555555555" },
        details: { person_id: TARGET, role: "operator", site_id: SITE_A },
      },
    ]);
    identical = true;
    const again = await app.inject({
      method: "POST",
      url: `/v1/people/${TARGET}/grants`,
      headers: admin().headers,
      payload: { role: "operator", siteId: SITE_A },
    });
    expect(again.statusCode).toBe(200);
    expect(db.audits).toHaveLength(1);
  });

  it("refuses a site on a tenant_admin grant, and a person who is not a member", async () => {
    const sited = await app.inject({
      method: "POST",
      url: `/v1/people/${TARGET}/grants`,
      headers: admin().headers,
      payload: { role: "tenant_admin", siteId: SITE_A },
    });
    expect(sited.statusCode).toBe(400);
    target = undefined;
    const stranger = await app.inject({
      method: "POST",
      url: `/v1/people/${TARGET}/grants`,
      headers: admin().headers,
      payload: { role: "viewer", siteId: null },
    });
    expect(stranger.statusCode).toBe(404);
  });

  it("revokes a grant, audited", async () => {
    const grantId = randomUUID();
    target = { status: "active", grants: [{ grantId, role: "analyst", siteId: null }] };
    const res = await app.inject({
      method: "DELETE",
      url: `/v1/grants/${grantId}`,
      headers: admin().headers,
    });
    expect(res.statusCode).toBe(204);
    expect(db.audits?.[0]).toMatchObject({
      action: "users.role_grant.revoked",
      details: { person_id: TARGET, role: "analyst", site_id: null },
    });
  });

  it("suspends a member, ending their sessions, and reactivates them", async () => {
    // F-09: the member's live sockets close once the suspension commits.
    const { socket, closed } = liveSocketOf(TARGET);
    const res = await app.inject({
      method: "POST",
      url: `/v1/people/${TARGET}/suspend`,
      headers: admin().headers,
    });
    expect(res.statusCode).toBe(200);
    expect(sql.some((s) => s.includes("app.session_delete_for_member"))).toBe(true);
    expect(db.audits?.[0]).toMatchObject({ action: "users.membership.suspended" });
    expect(closed).toEqual([LIVE_CLOSE.unauthenticated]);
    app.live.remove(socket);

    target = { status: "suspended", grants: [] };
    const back = await app.inject({
      method: "POST",
      url: `/v1/people/${TARGET}/reactivate`,
      headers: admin().headers,
    });
    expect(back.statusCode).toBe(200);
    expect(db.audits?.[1]).toMatchObject({ action: "users.membership.reactivated" });
  });

  it("refuses suspending oneself or an invitation", async () => {
    const me = admin();
    const self = await app.inject({
      method: "POST",
      url: `/v1/people/${me.personId}/suspend`,
      headers: me.headers,
    });
    expect(self.json()).toMatchObject({ type: PROBLEM_TYPES["not-on-self"].type });
    target = { status: "invited", grants: [] };
    const invited = await app.inject({
      method: "POST",
      url: `/v1/people/${TARGET}/suspend`,
      headers: admin().headers,
    });
    expect(invited.statusCode).toBe(400);
  });
});

describe("site level", () => {
  it("lets a site manager grant basic roles on their own site only", async () => {
    const own = await app.inject({
      method: "POST",
      url: `/v1/sites/${SITE_A}/people/${TARGET}/grants`,
      headers: managerOfA().headers,
      payload: { role: "viewer" },
    });
    expect(own.statusCode).toBe(201);
    const other = await app.inject({
      method: "POST",
      url: `/v1/sites/${SITE_B}/people/${TARGET}/grants`,
      headers: managerOfA().headers,
      payload: { role: "viewer" },
    });
    expect(other.statusCode).toBe(403);
    const higher = await app.inject({
      method: "POST",
      url: `/v1/sites/${SITE_A}/people/${TARGET}/grants`,
      headers: managerOfA().headers,
      payload: { role: "site_manager" },
    });
    expect(higher.statusCode).toBe(400);
  });

  it("revokes basic grants on the site, never an all-sites grant", async () => {
    const onSite = randomUUID();
    const allSites = randomUUID();
    target = {
      status: "active",
      grants: [
        { grantId: onSite, role: "operator", siteId: SITE_A },
        { grantId: allSites, role: "viewer", siteId: null },
      ],
    };
    const ok = await app.inject({
      method: "DELETE",
      url: `/v1/sites/${SITE_A}/grants/${onSite}`,
      headers: managerOfA().headers,
    });
    expect(ok.statusCode).toBe(204);
    const refused = await app.inject({
      method: "DELETE",
      url: `/v1/sites/${SITE_A}/grants/${allSites}`,
      headers: managerOfA().headers,
    });
    expect(refused.statusCode).toBe(403);
  });

  it("shows all-sites grants read-only and leaves out other sites' grants", async () => {
    target = {
      status: "active",
      grants: [
        { grantId: randomUUID(), role: "operator", siteId: SITE_A },
        { grantId: randomUUID(), role: "viewer", siteId: null },
        { grantId: randomUUID(), role: "analyst", siteId: SITE_B },
      ],
    };
    const res = await app.inject({
      method: "GET",
      url: `/v1/sites/${SITE_A}/people`,
      headers: managerOfA().headers,
    });
    const grants = res.json<{
      items: { grants: { siteId: string | null; readOnly: boolean }[] }[];
    }>().items[0]?.grants;
    expect(grants?.map((g) => [g.siteId, g.readOnly])).toEqual([
      [SITE_A, false],
      [null, true],
    ]);
  });
});

/** A live socket of `personId` registered with the hub (F-09), recording its close codes. */
function liveSocketOf(personId: string): { socket: LiveSocket; closed: number[] } {
  const closed: number[] = [];
  const socket = {
    ws: {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: () => undefined,
      close: (code: number) => closed.push(code),
    },
    idHash: Buffer.from(personId),
    tenantId,
    personId,
    sites: new Set<string>(),
  } as unknown as LiveSocket;
  app.live.add(socket);
  return { socket, closed };
}

describe("DELETE /v1/people/:personId", () => {
  const remove = (headers: Record<string, string>, personId = TARGET) =>
    app.inject({ method: "DELETE", url: `/v1/people/${personId}`, headers });

  it("removes the membership and its sessions first, then leaves the organization", async () => {
    // F-09: the member's live sockets close once the removal commits.
    const { socket, closed } = liveSocketOf(TARGET);
    const res = await remove(admin().headers);
    expect(res.statusCode).toBe(204);
    expect(closed).toEqual([LIVE_CLOSE.unauthenticated]);
    app.live.remove(socket);
    const del = sql.findIndex((x) => x.startsWith("DELETE FROM app.memberships"));
    const sessions = sql.findIndex((x) => x.includes("app.session_delete_for_member"));
    expect(del).toBeGreaterThanOrEqual(0);
    expect(sessions).toBeGreaterThan(del);
    expect(broker.calls.map((c) => c.verb)).toEqual(["leaveOrganization"]);
    expect(db.audits?.map((a) => [a.action, a.stage])).toEqual([
      ["users.membership.removed", "requested"],
      ["users.membership.removed", "succeeded"],
    ]);
  });

  it("cancels an invitation, deleting the account the tenant created", async () => {
    target = { status: "invited", grants: [] };
    memberAccountCreated = true;
    expect((await remove(admin().headers)).statusCode).toBe(204);
    expect(broker.calls.map((c) => c.verb)).toEqual(["leaveOrganization", "discardInvitee"]);
  });

  it("still answers 204 when Keycloak is down, recording the failure", async () => {
    broker.answers.leaveOrganization = () => {
      throw new BrokerUnavailable("down");
    };
    expect((await remove(admin().headers)).statusCode).toBe(204);
    expect(db.audits?.at(-1)).toMatchObject({
      action: "users.membership.removed",
      stage: "failed",
    });
  });

  it("refuses oneself, a site manager and an unknown person", async () => {
    const me = admin();
    expect((await remove(me.headers, me.personId)).json()).toMatchObject({
      type: PROBLEM_TYPES["not-on-self"].type,
    });
    expect((await remove(managerOfA().headers)).statusCode).toBe(403);
    target = undefined;
    expect((await remove(admin().headers)).statusCode).toBe(404);
  });
});
