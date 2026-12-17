// Synthetic test data (CLAUDE.md §5.2): tenants, robots, tokens and keys; not real data.
// Robot enrollment against PostgreSQL (F-07, plan item 25): issue, supersede,
// replay, every refusal with its audit row, races on one token, a missing
// signer, and the token kept out of answers and logs.
import { randomBytes, X509Certificate } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import {
  decodeEnrollmentToken,
  encodeEnrollmentToken,
  robotIdentity,
} from "@humanagi/robot-identity";
import { makeTestCa, makeTestCsr, type TestCa } from "@humanagi/robot-identity/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { robotSigner } from "../../src/robots/signer.js";
import { usersHarness, type TestTenant, type UsersHarness } from "../users/harness.js";

let h: UsersHarness;
let t: TestTenant;
let ca: TestCa;
const logLines: string[] = [];

beforeAll(async () => {
  ca = await makeTestCa();
  h = await usersHarness({
    logger: createLogger(
      "api",
      new Writable({
        write(chunk: Buffer, _e, cb) {
          logLines.push(chunk.toString());
          cb();
        },
      }),
    ),
    robots: {
      signer: robotSigner({
        intermediatePem: ca.intermediatePem,
        intermediateKeyPem: ca.signing.keyPem,
        rootPem: ca.rootPem,
      }),
      hostname: "robots.test:443",
    },
  });
});
afterAll(async () => {
  await h.close();
});

let adminHeaders: Record<string, string>;
let robotId: string;

beforeEach(async () => {
  await h.reset();
  t = await h.tenant();
  const a = await h.member(t, "tenant_admin");
  adminHeaders = await h.headers(t, a.personId, true);
  const model = await h.superuser.query<{ id: string }>(
    "SELECT id FROM app.robot_models WHERE code = 'A2-W'",
  );
  const created = await h.inject({
    method: "POST",
    url: `/v1/sites/${t.siteIds[0]}/robots`,
    headers: adminHeaders,
    payload: {
      name: "Q-07",
      modelId: model.rows[0]?.id,
      hardwareSerial: "SN-1",
      role: "inspection",
    },
  });
  robotId = created.json<{ id: string }>().id;
});

async function issueToken(): Promise<string> {
  const res = await h.inject({
    method: "POST",
    url: `/v1/sites/${t.siteIds[0]}/robots/${robotId}/enrollment-token`,
    headers: adminHeaders,
  });
  return res.json<{ token: string }>().token;
}

function enroll(token: string, csrPem: string) {
  return h.app.inject({
    method: "POST",
    url: "/v1/robot-enrollment",
    payload: { token, csr: csrPem },
  });
}

async function refusals(): Promise<unknown[]> {
  return (await h.audits(t.tenantId, "robots.enrollment.refused")).map((r) => r.details);
}

describe("enrollment", () => {
  it("serves the robot CA chain, intermediate then root", async () => {
    const res = await h.app.inject({ method: "GET", url: "/v1/robot-enrollment/ca" });
    expect(res.headers["content-type"]).toContain("application/pem-certificate-chain");
    expect(res.body).toContain(ca.intermediatePem.trim());
    expect(res.body.trim().endsWith(ca.rootPem.trim())).toBe(true);
  });

  it("issues the profile, sets it current, and audits it; a renewal supersedes the old one", async () => {
    const res = await enroll(await issueToken(), (await makeTestCsr()).csrPem);
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      certificate: string;
      chain: string;
      robot: { id: string; tenantId: string };
    }>();
    expect(robotIdentity(body.certificate)).toEqual({ tenantId: t.tenantId, robotId });
    expect(
      new X509Certificate(body.certificate).verify(new X509Certificate(body.chain).publicKey),
    ).toBe(true);
    expect(body.robot).toMatchObject({ id: robotId, tenantId: t.tenantId, name: "Q-07" });
    expect(await h.audits(t.tenantId, "robots.certificate.issued")).toHaveLength(1);

    await enroll(await issueToken(), (await makeTestCsr()).csrPem);
    const certs = await h.superuser.query<{ end_reason: string | null }>(
      "SELECT end_reason FROM app.robot_certificates WHERE robot_id = $1 ORDER BY issued_at",
      [robotId],
    );
    expect(certs.rows).toEqual([{ end_reason: "superseded" }, { end_reason: null }]);
    const issued = await h.audits(t.tenantId, "robots.certificate.issued");
    expect(
      (issued[1]?.details as { superseded_certificate_id: string | null })
        .superseded_certificate_id,
    ).not.toBeNull();
  });

  it("returns the same certificate for the same token and key, writing nothing", async () => {
    const token = await issueToken();
    const csr = await makeTestCsr();
    const first = await enroll(token, csr.csrPem);
    const again = await enroll(token, (await makeTestCsr({ keys: csr.keys })).csrPem);
    expect(again.statusCode).toBe(200);
    expect(again.json<{ certificate: string }>().certificate).toBe(
      first.json<{ certificate: string }>().certificate,
    );
    expect(await h.audits(t.tenantId, "robots.certificate.issued")).toHaveLength(1);
    expect(await refusals()).toEqual([]);
  });

  it("refuses a replay once the certificate was revoked, audited", async () => {
    const token = await issueToken();
    const csr = await makeTestCsr();
    await enroll(token, csr.csrPem);
    await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/robots/${robotId}/revoke`,
      headers: adminHeaders,
    });
    const res = await enroll(token, (await makeTestCsr({ keys: csr.keys })).csrPem);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["enrollment-token-used"].type });
    expect(await refusals()).toEqual([
      { token_id: decodeEnrollmentToken(token).tokenId, reason: "certificate-ended" },
    ]);
  });

  it("refuses a used token with a different key, audited", async () => {
    const token = await issueToken();
    await enroll(token, (await makeTestCsr()).csrPem);
    const res = await enroll(token, (await makeTestCsr()).csrPem);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["enrollment-token-used"].type });
    expect(await refusals()).toEqual([expect.objectContaining({ reason: "key-mismatch" })]);
  });

  it("refuses expired, cancelled, wrong-secret, retired-robot and suspended-tenant cases, each audited", async () => {
    const csr = (await makeTestCsr()).csrPem;
    const cases: [string, () => Promise<string>, string][] = [
      [
        "token-expired",
        async () => {
          const token = await issueToken();
          await h.superuser.query(
            "UPDATE app.robot_enrollment_tokens SET expires_at = now() - interval '1 second'",
          );
          return token;
        },
        "enrollment-token-expired",
      ],
      [
        "token-cancelled",
        async () => {
          const token = await issueToken();
          await h.inject({
            method: "DELETE",
            url: `/v1/sites/${t.siteIds[0]}/robots/${robotId}/enrollment-token`,
            headers: adminHeaders,
          });
          return token;
        },
        "enrollment-token-cancelled",
      ],
      [
        "wrong-secret",
        async () => {
          const real = decodeEnrollmentToken(await issueToken());
          return encodeEnrollmentToken({ ...real, secret: randomBytes(32) });
        },
        "enrollment-token-invalid",
      ],
    ];
    for (const [reason, makeToken, problem] of cases) {
      const res = await enroll(await makeToken(), csr);
      expect(res.json(), reason).toMatchObject({
        type: PROBLEM_TYPES[problem as keyof typeof PROBLEM_TYPES].type,
      });
      expect((await refusals()).at(-1), reason).toMatchObject({ reason });
    }

    const forTenant = await issueToken();
    await h.platform.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [
      t.tenantId,
    ]);
    expect((await enroll(forTenant, csr)).json()).toMatchObject({
      type: PROBLEM_TYPES["tenant-not-active"].type,
    });
    expect((await refusals()).at(-1)).toMatchObject({ reason: "tenant-not-active" });
    await h.platform.query("UPDATE app.tenants SET status = 'active' WHERE id = $1", [t.tenantId]);

    const forRetired = await issueToken();
    await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/robots/${robotId}/retire`,
      headers: adminHeaders,
    });
    expect((await enroll(forRetired, csr)).json()).toMatchObject({
      type: PROBLEM_TYPES["robot-retired"].type,
    });
    expect((await refusals()).at(-1)).toMatchObject({ reason: "robot-retired" });
  });

  it("refuses an unsupported key type or an unreadable request, audited", async () => {
    const rsa = await enroll(
      await issueToken(),
      (await makeTestCsr({ keyAlgorithm: "RSA" })).csrPem,
    );
    expect(rsa.json()).toMatchObject({ type: PROBLEM_TYPES["key-type-unsupported"].type });
    const bad = await enroll(await issueToken(), "not a certificate request");
    expect(bad.json()).toMatchObject({ type: PROBLEM_TYPES["csr-invalid"].type });
    expect((await refusals()).map((r) => (r as { reason: string }).reason)).toEqual([
      "key-type-unsupported",
      "csr-invalid",
    ]);
  });

  it("refuses an unknown token and a mistyped one without an audit row", async () => {
    const real = decodeEnrollmentToken(await issueToken());
    const unknown = encodeEnrollmentToken({
      ...real,
      tokenId: "70000000-0000-4000-8000-0000000000ff",
    });
    const csr = (await makeTestCsr()).csrPem;
    expect((await enroll(unknown, csr)).json()).toMatchObject({
      type: PROBLEM_TYPES["enrollment-token-invalid"].type,
    });
    const before = logLines.length;
    const mistyped = `${unknown.slice(0, -1)}${unknown.endsWith("A") ? "B" : "A"}`;
    expect((await enroll(mistyped, csr)).statusCode).toBe(401);
    expect(await refusals()).toEqual([]);
    // The only trace of an unaudited refusal: its reason and the client address.
    const refused = logLines
      .slice(before)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["event"] === "robot.enroll.refused");
    expect(refused).toEqual([
      expect.objectContaining({ reason: "bad-check", client_address: "127.0.0.1" }),
    ]);
  });

  it("refuses a token whose tenant field names another tenant, and leaves both tokens unspent", async () => {
    const other = await h.tenant();
    const otherAdmin = await h.member(other, "tenant_admin");
    const otherHeaders = await h.headers(other, otherAdmin.personId, true);
    const model = await h.superuser.query<{ id: string }>(
      "SELECT id FROM app.robot_models WHERE code = 'A2-W'",
    );
    const otherRobot = (
      await h.inject({
        method: "POST",
        url: `/v1/sites/${other.siteIds[0]}/robots`,
        headers: otherHeaders,
        payload: {
          name: "Q-07",
          modelId: model.rows[0]?.id,
          hardwareSerial: "SN-1",
          role: "inspection",
        },
      })
    ).json<{ id: string }>().id;
    const otherToken = (
      await h.inject({
        method: "POST",
        url: `/v1/sites/${other.siteIds[0]}/robots/${otherRobot}/enrollment-token`,
        headers: otherHeaders,
      })
    ).json<{ token: string }>().token;
    const mine = await issueToken();

    // Another tenant's token and secret, relabelled with this tenant: row-level
    // security finds no such token here.
    const relabelled = encodeEnrollmentToken({
      ...decodeEnrollmentToken(otherToken),
      tenantId: t.tenantId,
    });
    const res = await enroll(relabelled, (await makeTestCsr()).csrPem);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ type: PROBLEM_TYPES["enrollment-token-invalid"].type });
    const used = await h.superuser.query<{ used: number }>(
      "SELECT count(*)::int AS used FROM app.robot_enrollment_tokens WHERE used_at IS NOT NULL",
    );
    expect(used.rows[0]?.used).toBe(0);
    expect(await h.superuser.query("SELECT 1 FROM app.robot_certificates")).toMatchObject({
      rowCount: 0,
    });
    // Both tokens still enroll their own robots.
    expect((await enroll(mine, (await makeTestCsr()).csrPem)).statusCode).toBe(200);
    expect((await enroll(otherToken, (await makeTestCsr()).csrPem)).statusCode).toBe(200);
  });

  it("records the robot as the actor of what enrollment audits", async () => {
    await enroll(await issueToken(), (await makeTestCsr()).csrPem);
    await enroll(await issueToken(), "not a certificate request");
    const rows = await h.superuser.query<{ action: string; actor_kind: string; actor_id: string }>(
      "SELECT action, actor_kind, actor_id FROM app.audit_events WHERE tenant_id = $1 AND action IN ('robots.certificate.issued', 'robots.enrollment.refused') ORDER BY seq",
      [t.tenantId],
    );
    expect(rows.rows).toEqual([
      { action: "robots.certificate.issued", actor_kind: "robot", actor_id: robotId },
      { action: "robots.enrollment.refused", actor_kind: "robot", actor_id: robotId },
    ]);
  });

  it("issues one certificate when two requests race with one token and one key", async () => {
    const token = await issueToken();
    const csr = await makeTestCsr();
    const [a, b] = await Promise.all([
      enroll(token, csr.csrPem),
      enroll(token, (await makeTestCsr({ keys: csr.keys })).csrPem),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json<{ certificate: string }>().certificate).toBe(
      b.json<{ certificate: string }>().certificate,
    );
    expect(await h.audits(t.tenantId, "robots.certificate.issued")).toHaveLength(1);
  });

  it("gives the loser of a race with another key enrollment-token-used, audited, never a 500", async () => {
    const token = await issueToken();
    const [a, b] = await Promise.all([
      enroll(token, (await makeTestCsr()).csrPem),
      enroll(token, (await makeTestCsr()).csrPem),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(await refusals()).toEqual([expect.objectContaining({ reason: "key-mismatch" })]);
  });

  it("never puts the token in an answer or a log line", async () => {
    const token = await issueToken();
    const before = logLines.length;
    const ok = await enroll(token, (await makeTestCsr()).csrPem);
    const refused = await enroll(token, (await makeTestCsr()).csrPem);
    const secret = token.split(".")[3] ?? "";
    expect(secret.length).toBeGreaterThan(20);
    for (const text of [ok.body, refused.body, ...logLines.slice(before)]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("without a robot CA", () => {
  it("answers 503 to the CA fetch, enrollment and token issue", async () => {
    const bare = await usersHarness();
    try {
      await bare.reset();
      const tt = await bare.tenant();
      const a = await bare.member(tt, "tenant_admin");
      const headers = await bare.headers(tt, a.personId, true);
      const ca503 = await bare.app.inject({ method: "GET", url: "/v1/robot-enrollment/ca" });
      expect(ca503.statusCode).toBe(503);
      const enroll503 = await bare.app.inject({
        method: "POST",
        url: "/v1/robot-enrollment",
        payload: { token: "hfe1.x", csr: "x" },
      });
      expect(enroll503.json()).toMatchObject({
        type: PROBLEM_TYPES["enrollment-unavailable"].type,
      });
      const model = await bare.superuser.query<{ id: string }>(
        "SELECT id FROM app.robot_models LIMIT 1",
      );
      const robot = await bare.inject({
        method: "POST",
        url: `/v1/sites/${tt.siteIds[0]}/robots`,
        headers,
        payload: { name: "R", modelId: model.rows[0]?.id, hardwareSerial: "S", role: "guide" },
      });
      const token = await bare.inject({
        method: "POST",
        url: `/v1/sites/${tt.siteIds[0]}/robots/${robot.json<{ id: string }>().id}/enrollment-token`,
        headers,
      });
      expect(token.statusCode).toBe(503);
    } finally {
      await bare.close();
    }
  });
});
