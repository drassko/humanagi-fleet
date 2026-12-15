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
import { buildBroker, isApiClient } from "./broker.js";
import { VERBS } from "./broker-client.js";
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
