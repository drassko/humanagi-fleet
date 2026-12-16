// Synthetic test data: not real people or organizations (CLAUDE.md §5.2).
/**
 * The broker's verbs over HTTP, without TLS (F-31, plan item 14): schemas,
 * answers, refusals and logs that never carry a code. The certificate check is
 * `isApiClient`; mutual TLS itself is probed by check-isolation.sh.
 */
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeycloakError } from "../keycloak/admin-client.js";
import { FakeKeycloak } from "../testing/fake-keycloak.js";
import { LockPoolBusy } from "../db/errors.js";
import type { PlatformContext } from "../db/platform.js";
import { buildBroker, isApiClient } from "./broker.js";
import { PLATFORM_VERBS, VERBS } from "./broker-client.js";
import { ProvisionRefused } from "./refused.js";
import type { Provisioning } from "./service.js";
import { createInvitees, InviteeRefused, type Invitees } from "./invitee.js";

let lines: string[];
let app: Awaited<ReturnType<typeof buildBroker>>;
let kc: FakeKeycloak;
let invitees: Invitees;
let orgId: string;
const tenantId = "1c2d3e4f-0000-4000-8000-000000000001";

beforeEach(async () => {
  lines = [];
  kc = new FakeKeycloak();
  orgId = kc.addOrg();
  invitees = createInvitees(kc.admin(), { code: () => "SECRETCODEABCDEFGHJK" });
  app = await buildBroker({
    invitees,
    logger: createLogger(
      "provision-broker",
      new Writable({
        write(chunk: Buffer, _e, cb) {
          lines.push(chunk.toString());
          cb();
        },
      }),
    ),
  });
});

afterEach(async () => {
  await app.close();
});

const post = (path: string, payload: object) => app.inject({ method: "POST", url: path, payload });
const ensureBody = () => ({
  tenantId,
  orgId,
  email: "ana@example.test",
  firstName: "Ana",
  lastName: "Invitee",
  admin: false,
  allowNew: true,
  allowExisting: false,
});

describe("the broker's verbs", () => {
  it("answers invitee.ensure with the code, and never logs it", async () => {
    const res = await post(VERBS.ensureInvitee, ensureBody());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ kind: "new", code: "SECRETCODEABCDEFGHJK" });
    expect(lines.join("")).not.toContain("SECRETCODEABCDEFGHJK");
    expect(lines.join("")).toContain('"verb":"invitee.ensure"');
  });

  it("serves every verb", async () => {
    const ensured = (await post(VERBS.ensureInvitee, ensureBody())).json<{ subject: string }>();
    const subject = ensured.subject;
    for (const [path, body] of [
      [VERBS.reissueCode, { tenantId, orgId, subject, admin: false, discard: true }],
      [VERBS.taggedAccounts, { tenantId, orgId }],
      [VERBS.orgMembers, { tenantId, orgId }],
      [VERBS.leaveOrganization, { tenantId, orgId, subject }],
      [VERBS.discardInvitee, { tenantId, orgId, subject }],
    ] as const) {
      expect((await post(path, body)).statusCode, path).toBe(200);
    }
  });

  it("refuses a body outside its schema", async () => {
    const res = await post(VERBS.ensureInvitee, { ...ensureBody(), extra: 1 });
    expect(res.statusCode).toBe(400);
  });

  it("answers 400 email-refused, and 502 when Keycloak fails", async () => {
    invitees.ensureInvitee = () => Promise.reject(new InviteeRefused("no"));
    expect((await post(VERBS.ensureInvitee, ensureBody())).json()).toEqual({
      error: "email-refused",
    });
    invitees.ensureInvitee = () => Promise.reject(new KeycloakError("POST /users", 500));
    expect((await post(VERBS.ensureInvitee, ensureBody())).statusCode).toBe(502);
  });
});

// F-39 (plan item 23): the platform verbs, over a scripted provisioning service.
describe("the broker's platform verbs", () => {
  const actorId = "2c3d4e5f-0000-4000-8000-000000000002";
  const requestId = "5d1f0c2e-7a7b-4c38-9f45-8f2b8c7f6a10";
  const admin = { email: "ana@acme.example", firstName: "Ana", lastName: "Admin" };
  const createBody = () => ({
    actorId,
    name: "Acme Plant",
    alias: "acme",
    emailDomains: ["acme.example"],
    admin,
  });
  const inviteBody = () => ({ actorId, tenantId, reason: null, admin });
  const invitedUntil = new Date("2026-12-23T10:00:00.000Z");

  let contexts: PlatformContext[];
  let next: () => Promise<unknown>;
  let platform: Awaited<ReturnType<typeof buildBroker>>;

  beforeEach(async () => {
    contexts = [];
    next = () => Promise.resolve(undefined);
    const record =
      <T>(answer: () => T) =>
      async (ctx: PlatformContext): Promise<T> => {
        contexts.push(ctx);
        await next();
        return answer();
      };
    const provisioning = {
      listTenants: record(() => [
        {
          tenantId,
          name: "Acme Plant",
          alias: "acme",
          status: "active" as const,
          emailDomains: ["acme.example"],
          createdAt: invitedUntil,
          awaitingFirstAdmin: true,
        },
      ]),
      createTenant: record(() => ({
        email: admin.email,
        personId: actorId,
        tenantId,
        link: "https://console.example.test/v1/auth/login?intent=tenant&org=acme",
        code: "SECRETCODEABCDEFGHJK",
        invitedUntil,
      })),
      inviteTenantAdmin: record(() => ({
        email: admin.email,
        personId: actorId,
        membershipId: tenantId,
        link: "https://console.example.test/v1/auth/login?intent=tenant&org=acme",
        code: "SECRETCODEABCDEFGHJK",
        invitedUntil,
      })),
    } as unknown as Provisioning;
    platform = await buildBroker({
      invitees,
      provisioning,
      logger: createLogger(
        "provision-broker",
        new Writable({
          write(chunk: Buffer, _e, cb) {
            lines.push(chunk.toString());
            cb();
          },
        }),
      ),
    });
  });

  afterEach(async () => {
    await platform.close();
  });

  /** `id` null sends no X-Request-Id. */
  const call = (path: string, payload: object, id: string | null = requestId) =>
    platform.inject({
      method: "POST",
      url: path,
      payload,
      headers: id === null ? {} : { "x-request-id": id },
    });

  it.each([
    [PLATFORM_VERBS.listTenants, () => ({})],
    [PLATFORM_VERBS.createTenant, createBody],
    [PLATFORM_VERBS.inviteTenantAdmin, inviteBody],
  ])("%s answers a valid body, with the request ID as the audit request ID", async (path, body) => {
    const res = await call(path, body());
    expect(res.statusCode).toBe(200);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.requestId).toBe(requestId);
    expect(lines.join("")).toContain(`"request_id":"${requestId}"`);
    expect(lines.join("")).not.toContain("SECRETCODEABCDEFGHJK");
  });

  it("acts as the named super admin for create and invite, and as the system for the list", async () => {
    await call(PLATFORM_VERBS.createTenant, createBody());
    await call(PLATFORM_VERBS.inviteTenantAdmin, inviteBody());
    await call(PLATFORM_VERBS.listTenants, {});
    expect(contexts.map((c) => c.actor)).toEqual([
      { kind: "person", id: actorId },
      { kind: "person", id: actorId },
      { kind: "system" },
    ]);
  });

  it("answers create with the invitation and times as ISO strings", async () => {
    expect((await call(PLATFORM_VERBS.createTenant, createBody())).json()).toEqual({
      tenantId,
      personId: actorId,
      link: "https://console.example.test/v1/auth/login?intent=tenant&org=acme",
      code: "SECRETCODEABCDEFGHJK",
      invitedUntil: "2026-12-23T10:00:00.000Z",
    });
  });

  it.each([
    [PLATFORM_VERBS.createTenant, () => ({ ...createBody(), extra: 1 })],
    [PLATFORM_VERBS.createTenant, () => ({ ...createBody(), actorId: "not-a-uuid" })],
    [PLATFORM_VERBS.inviteTenantAdmin, () => ({ ...inviteBody(), reason: "x".repeat(501) })],
    [PLATFORM_VERBS.listTenants, () => ({ extra: 1 })],
  ])("%s refuses a body outside its schema", async (path, body) => {
    expect((await call(path, body())).statusCode).toBe(400);
    expect(contexts).toEqual([]);
  });

  it.each([null, "", "has spaces", "x".repeat(65), "cli:tenant:create"])(
    "refuses the request ID %j",
    async (id) => {
      const res = await call(PLATFORM_VERBS.createTenant, createBody(), id);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "request-id" });
      expect(contexts).toEqual([]);
    },
  );

  it.each([
    ["tenant-exists", 409],
    ["domain-taken", 409],
    ["email-domain-not-allowed", 403],
    ["tenant-not-found", 404],
    ["in-progress", 409],
    ["email-invalid", 422],
  ] as const)("answers the refusal %s with %i and its code", async (code, status) => {
    next = () => Promise.reject(new ProvisionRefused(code));
    const res = await call(PLATFORM_VERBS.createTenant, createBody());
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ error: "refused", code });
    expect(lines.join("")).toContain(`"refusal":"${code}"`);
  });

  it("answers Keycloak refusing the email as email-invalid", async () => {
    next = () => Promise.reject(new InviteeRefused("no"));
    const res = await call(PLATFORM_VERBS.inviteTenantAdmin, inviteBody());
    expect([res.statusCode, res.json()]).toEqual([
      422,
      { error: "refused", code: "email-invalid" },
    ]);
  });

  it("answers a full lock pool with 503 and Retry-After", async () => {
    next = () => Promise.reject(new LockPoolBusy("full"));
    const res = await call(PLATFORM_VERBS.createTenant, createBody());
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("5");
  });

  it("answers a Keycloak failure with 502", async () => {
    next = () => Promise.reject(new KeycloakError("POST /organizations", 500));
    expect((await call(PLATFORM_VERBS.createTenant, createBody())).statusCode).toBe(502);
  });

  it("answers 503 when it has no provisioning service", async () => {
    const res = await post(PLATFORM_VERBS.listTenants, {});
    expect(res.statusCode).toBe(400);
    const withId = await app.inject({
      method: "POST",
      url: PLATFORM_VERBS.listTenants,
      payload: {},
      headers: { "x-request-id": requestId },
    });
    expect(withId.statusCode).toBe(503);
  });
});

describe("isApiClient", () => {
  it("accepts only api's name with client-authentication usage", () => {
    const clientAuth = ["1.3.6.1.5.5.7.3.2"];
    expect(isApiClient({ subjectaltname: "DNS:api", ext_key_usage: clientAuth })).toBe(true);
    expect(isApiClient({ subjectaltname: "DNS:api", ext_key_usage: ["1.3.6.1.5.5.7.3.1"] })).toBe(
      false,
    );
    expect(isApiClient({ subjectaltname: "DNS:api-test", ext_key_usage: clientAuth })).toBe(false);
    expect(isApiClient({})).toBe(false);
  });
});
